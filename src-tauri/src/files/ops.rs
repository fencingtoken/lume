//! File creation, rename/move and Trash delete inside opened workspaces.

use std::fs;
use std::path::{Path, PathBuf};

use super::FileNode;

/// Entry names Lume is willing to create or rename to. Rejects separators,
/// traversal segments and the Git metadata directory. The parent is validated
/// separately (canonicalised + inside a registered workspace).
pub(super) fn validate_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name == "." || name == ".." {
        return Err("名称不能为空，也不能是 . 或 ..".into());
    }
    if name.contains('/') || name.contains('\\') {
        return Err("名称不能包含路径分隔符".into());
    }
    if name.contains('\0') {
        return Err("名称包含无效字符".into());
    }
    if name.len() > 255 {
        return Err("名称过长".into());
    }
    // Case-insensitive like the macOS default volume, where ".GIT" is ".git".
    if name.eq_ignore_ascii_case(".git") {
        return Err("不能对 .git 目录执行此操作".into());
    }
    Ok(())
}

/// True when any component of `path` is `.git` (in any letter case, see
/// validate_entry_name). Lume never writes Git metadata.
pub(super) fn path_has_git_component(path: &Path) -> bool {
    path.components()
        .any(|component| component.as_os_str().eq_ignore_ascii_case(".git"))
}

/// An existing entry addressed by the renderer, with a final symlink left
/// unresolved. Renaming or deleting a link must act on the link itself, as
/// Finder does; canonicalising the whole path moved or trashed the link's
/// target instead, and refused links whose target is outside the workspaces.
struct Entry {
    path: PathBuf,
    is_link: bool,
}

fn locate_entry(raw: &str) -> Result<Entry, String> {
    let access = |e: std::io::Error| format!("无法访问该文件或文件夹（{e}）");
    let requested = Path::new(raw);
    let parent = requested
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty());
    if let (Some(parent), Some(name)) = (parent, requested.file_name()) {
        let candidate = dunce::canonicalize(parent).map_err(access)?.join(name);
        let metadata = fs::symlink_metadata(&candidate).map_err(access)?;
        if metadata.file_type().is_symlink() {
            return Ok(Entry {
                path: candidate,
                is_link: true,
            });
        }
    }
    // Not a link: the canonical path also carries the on-disk letter case.
    let path = dunce::canonicalize(requested).map_err(access)?;
    Ok(Entry {
        path,
        is_link: false,
    })
}

/// Scope gate for an entry that is about to change. A link is checked by the
/// folder that holds it (its target may point anywhere); anything else by its
/// canonical path. Read grants never allow file operations.
fn require_entry_scope(entry: &Entry) -> Result<(), String> {
    match entry.path.parent() {
        Some(parent) if entry.is_link => crate::files::scope::require_workspace(parent),
        _ => crate::files::scope::require_workspace(&entry.path),
    }
}

/// True when the existing `target` is `source` under another letter case, so
/// the rename only changes the case of the name. On a case-insensitive volume
/// (the macOS default) both names resolve to the same entry.
fn is_case_only_rename(source: &Path, target: &Path, existing: &fs::Metadata) -> bool {
    let same_name = match (source.file_name(), target.file_name()) {
        (Some(left), Some(right)) => {
            left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
        }
        _ => false,
    };
    same_name && source.parent() == target.parent() && same_entry(source, target, existing)
}

/// Both names reach one entry: same device and inode.
#[cfg(unix)]
fn same_entry(source: &Path, _target: &Path, existing: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    fs::symlink_metadata(source)
        .map(|metadata| metadata.dev() == existing.dev() && metadata.ino() == existing.ino())
        .unwrap_or(false)
}

/// Windows: std has no stable file id, but canonicalize returns the final
/// path with the on-disk name, so two spellings of one entry resolve to the
/// same path (NTFS folders are case-insensitive by default).
#[cfg(windows)]
fn same_entry(source: &Path, target: &Path, _existing: &fs::Metadata) -> bool {
    match (dunce::canonicalize(source), dunce::canonicalize(target)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

#[cfg(not(any(unix, windows)))]
fn same_entry(_source: &Path, _target: &Path, _existing: &fs::Metadata) -> bool {
    false
}

/// Workspace-relative, forward-slash path for a node that already exists.
/// Falls back to the file name when the owning root cannot be resolved. The
/// root is found through the parent: resolving the entry itself would follow a
/// symlink to wherever it points.
fn workspace_rel_path(path: &Path) -> String {
    if let Some(root) = path.parent().and_then(crate::files::scope::root_for) {
        if let Ok(rel) = path.strip_prefix(&root) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

pub(super) fn node_for(path: &Path) -> Result<FileNode, String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    let is_dir = metadata.is_dir();
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let is_symlink = metadata.file_type().is_symlink();
    Ok(FileNode {
        name: name.clone(),
        path: path.to_string_lossy().to_string(),
        rel_path: workspace_rel_path(path),
        kind: if is_dir { "dir".into() } else { "file".into() },
        size: if is_dir { 0 } else { metadata.len() },
        is_symlink,
        hidden: name.starts_with('.'),
    })
}

/// Create an empty UTF-8 file or a directory below an existing parent.
///
/// The parent is canonicalised and must live inside a registered workspace; the
/// target must not exist yet (created with `create_new` so a race cannot
/// clobber an existing file) and may not touch `.git`. Returns the new entry in
/// the same shape as `fs_list_dir`.
#[tauri::command]
pub async fn fs_create(path: String, kind: String) -> Result<FileNode, String> {
    crate::blocking::run(move || fs_create_sync(path, kind)).await
}

pub(crate) fn fs_create_sync(path: String, kind: String) -> Result<FileNode, String> {
    let kind = kind.trim().to_string();
    if kind != "file" && kind != "dir" {
        return Err("不支持的类型".into());
    }
    let requested = PathBuf::from(path.trim());
    if path.trim().is_empty() {
        return Err("需要提供路径".into());
    }
    if !requested.is_absolute() {
        return Err("路径必须是绝对路径".into());
    }
    let name = requested
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or_else(|| "需要提供名称".to_string())?;
    validate_entry_name(&name)?;
    let parent_raw = requested
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| "需要提供父目录".to_string())?;
    let parent = dunce::canonicalize(parent_raw).map_err(|e| format!("无法访问该目录（{e}）"))?;
    if !parent.is_dir() {
        return Err("父路径不是文件夹".into());
    }
    crate::files::scope::require_workspace(&parent)?;
    if path_has_git_component(&parent) {
        return Err("不能修改 .git 中的内容".into());
    }
    let target = parent.join(&name);
    if fs::symlink_metadata(&target).is_ok() {
        return Err("同名文件或文件夹已存在".into());
    }
    if kind == "dir" {
        fs::create_dir(&target).map_err(|e| format!("无法创建文件夹（{e}）"))?;
    } else {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| format!("无法创建文件（{e}）"))?;
    }
    crate::git::worktree_cache_invalidate_paths([target.as_path()]);
    node_for(&target)
}

/// Rename or move an entry inside the opened workspaces.
///
/// Both the source and the destination parent are canonicalised and must be in
/// scope. Workspace roots, `.git` contents, existing destinations and moving a
/// folder into itself are rejected. A cross-volume move of a single file falls
/// back to copy + delete; folders stay on one volume (the UI only offers
/// in-workspace moves, which share a volume in practice).
#[tauri::command]
pub async fn fs_rename(path: String, new_path: String) -> Result<FileNode, String> {
    crate::blocking::run(move || fs_rename_sync(path, new_path)).await
}

pub(crate) fn fs_rename_sync(path: String, new_path: String) -> Result<FileNode, String> {
    let source_raw = path.trim();
    if source_raw.is_empty() {
        return Err("需要提供源路径".into());
    }
    let entry = locate_entry(source_raw)?;
    require_entry_scope(&entry)?;
    let source = entry.path;
    if !entry.is_link && crate::files::scope::is_root(&source) {
        return Err("不能重命名或移动工作区根目录".into());
    }
    if path_has_git_component(&source) {
        return Err("不能修改 .git 中的内容".into());
    }

    let destination_raw = new_path.trim();
    if destination_raw.is_empty() {
        return Err("需要提供目标路径".into());
    }
    let destination = PathBuf::from(destination_raw);
    if !destination.is_absolute() {
        return Err("目标路径必须是绝对路径".into());
    }
    let name = destination
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .ok_or_else(|| "需要提供目标名称".to_string())?;
    validate_entry_name(&name)?;
    let destination_parent_raw = destination
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| "需要提供目标文件夹".to_string())?;
    let destination_parent =
        dunce::canonicalize(destination_parent_raw).map_err(|_| "目标文件夹不存在".to_string())?;
    if !destination_parent.is_dir() {
        return Err("目标路径不是文件夹".into());
    }
    crate::files::scope::require_workspace(&destination_parent)?;
    if path_has_git_component(&destination_parent) {
        return Err("不能修改 .git 中的内容".into());
    }
    let target = destination_parent.join(&name);
    if target == source {
        return node_for(&source);
    }
    if let Ok(existing) = fs::symlink_metadata(&target) {
        if !is_case_only_rename(&source, &target, &existing) {
            return Err("目标位置已存在同名文件或文件夹".into());
        }
    }
    if !entry.is_link && source.is_dir() && target.starts_with(&source) {
        return Err("不能把文件夹移动到它自身内部".into());
    }
    if let Err(error) = fs::rename(&source, &target) {
        // EXDEV: the destination is on another volume. A single file can be
        // copied safely; folders keep their error so nothing is half-moved.
        let cross_volume = error.raw_os_error() == Some(18);
        if !cross_volume {
            return Err(format!("无法移动文件（{error}）"));
        }
        if entry.is_link || source.is_file() {
            // copy_entry recreates a link as a link and keeps file permissions.
            copy_entry(&source, &target)?;
            if fs::symlink_metadata(&target).is_err() {
                return Err(format!("无法移动文件（{error}）"));
            }
            fs::remove_file(&source).map_err(|e| format!("无法删除源文件（{e}）"))?;
        } else {
            return Err("暂不支持跨磁盘移动文件夹，请先在访达中移动".into());
        }
    }
    crate::git::worktree_cache_invalidate_paths([source.as_path(), target.as_path()]);
    node_for(&target)
}

/// Copy one entry into `target` recursively.
///
/// Symlinks are recreated as links (never followed) so a copy cannot pull in
/// content from outside the opened workspaces, and nested `.git` metadata is
/// skipped: Lume never clones Git metadata it did not create. Directory
/// permissions are applied after their children exist, so a read-only source
/// folder is still copyable.
fn copy_entry(source: &Path, target: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(source).map_err(|e| format!("无法读取文件信息（{e}）"))?;
    if metadata.file_type().is_symlink() {
        #[cfg(unix)]
        {
            let link = fs::read_link(source).map_err(|e| format!("无法读取符号链接（{e}）"))?;
            std::os::unix::fs::symlink(&link, target)
                .map_err(|e| format!("无法创建符号链接（{e}）"))?;
        }
        #[cfg(not(unix))]
        {
            // Windows symlinks need privileges; skipping is safer than following
            // the link and copying a target that may live outside the scope.
            let _ = target;
        }
        return Ok(());
    }
    if metadata.is_dir() {
        fs::create_dir(target).map_err(|e| format!("无法创建文件夹（{e}）"))?;
        let entries = fs::read_dir(source).map_err(|e| format!("无法读取文件夹（{e}）"))?;
        for entry in entries.flatten() {
            let name = entry.file_name();
            // Never copy nested Git metadata; Lume does not write .git contents.
            if name.eq_ignore_ascii_case(".git") {
                continue;
            }
            copy_entry(&entry.path(), &target.join(&name))?;
        }
        fs::set_permissions(target, metadata.permissions())
            .map_err(|e| format!("无法复制文件夹权限（{e}）"))?;
        return Ok(());
    }
    // std::fs::copy preserves the permission bits and works across volumes.
    fs::copy(source, target).map_err(|e| format!("无法复制文件（{e}）"))?;
    Ok(())
}

/// Copy a file or folder into a destination folder inside an opened workspace.
///
/// `destination` is the destination **directory** (not a full path); the copy
/// reuses the source name unless `name` overrides it, which is what the explorer
/// uses to resolve conflicts ("README copy.md", "README copy 2.md"…). Source and
/// destination are canonicalised and must be in scope. Workspace roots, `.git`
/// contents, existing target names and copying a folder into itself are
/// rejected. Directories are copied recursively; a single file may be copied
/// across volumes.
#[tauri::command]
pub async fn fs_copy(
    source: String,
    destination: String,
    name: Option<String>,
) -> Result<FileNode, String> {
    crate::blocking::run(move || fs_copy_sync(source, destination, name)).await
}

pub(crate) fn fs_copy_sync(
    source: String,
    destination: String,
    name: Option<String>,
) -> Result<FileNode, String> {
    let source_raw = source.trim();
    if source_raw.is_empty() {
        return Err("需要提供源路径".into());
    }
    let source =
        dunce::canonicalize(source_raw).map_err(|e| format!("无法访问该文件或文件夹（{e}）"))?;
    crate::files::scope::require_workspace(&source)?;
    if crate::files::scope::is_root(&source) {
        return Err("不能复制工作区根目录".into());
    }
    if path_has_git_component(&source) {
        return Err("不能复制 .git 中的内容".into());
    }
    copy_into_workspace(&source, &destination, name)
}

/// Copy a canonical, already-authorised `source` into a destination folder
/// inside an opened workspace. Shared by `fs_copy` (source in scope) and the
/// system-clipboard / Finder-drop import (source granted by the pasteboard or
/// the drop). Never overwrites: an existing target name is an error, and the
/// explorer retries with "name copy", "name copy 2"…
pub(super) fn copy_into_workspace(
    source: &Path,
    destination: &str,
    name: Option<String>,
) -> Result<FileNode, String> {
    let source = source.to_path_buf();
    let destination_raw = destination.trim();
    if destination_raw.is_empty() {
        return Err("需要提供目标文件夹".into());
    }
    let destination_dir = PathBuf::from(destination_raw);
    if !destination_dir.is_absolute() {
        return Err("目标路径必须是绝对路径".into());
    }
    let destination_dir =
        dunce::canonicalize(&destination_dir).map_err(|_| "目标文件夹不存在".to_string())?;
    if !destination_dir.is_dir() {
        return Err("目标路径不是文件夹".into());
    }
    crate::files::scope::require_workspace(&destination_dir)?;
    if path_has_git_component(&destination_dir) {
        return Err("不能修改 .git 中的内容".into());
    }

    let name = match name {
        Some(value) => value.trim().to_string(),
        None => source
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .ok_or_else(|| "需要提供名称".to_string())?,
    };
    validate_entry_name(&name)?;
    let target = destination_dir.join(&name);
    if fs::symlink_metadata(&target).is_ok() {
        return Err("目标位置已存在同名文件或文件夹".into());
    }
    if target == source {
        return Err("目标位置已存在同名文件或文件夹".into());
    }
    if source.is_dir() && target.starts_with(&source) {
        return Err("不能把文件夹复制到它自身内部".into());
    }

    if let Err(error) = copy_entry(&source, &target) {
        // Do not leave a half-copied tree behind when a nested entry fails.
        let _ = if source.is_dir() {
            fs::remove_dir_all(&target)
        } else {
            fs::remove_file(&target)
        };
        return Err(error);
    }
    crate::git::worktree_cache_invalidate_paths([target.as_path()]);
    node_for(&target)
}

/// Move a file or folder to the system Trash. Never deletes permanently.
///
/// Workspace roots and anything inside `.git` are rejected; the target must
/// live inside a registered workspace.
#[tauri::command]
pub async fn fs_delete_to_trash(path: String) -> Result<(), String> {
    crate::blocking::run(move || fs_delete_to_trash_sync(path)).await
}

pub(crate) fn fs_delete_to_trash_sync(path: String) -> Result<(), String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("需要提供路径".into());
    }
    let entry = locate_entry(raw)?;
    require_entry_scope(&entry)?;
    if !entry.is_link && crate::files::scope::is_root(&entry.path) {
        return Err("不能删除工作区根目录".into());
    }
    if path_has_git_component(&entry.path) {
        return Err("不能删除 .git 中的内容".into());
    }
    // trash resolves only the parent folder, so a link is trashed as a link.
    trash::delete(&entry.path).map_err(|e| format!("无法移入废纸篓（{e}）"))?;
    crate::git::worktree_cache_invalidate_paths([entry.path.as_path()]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    // The command wrappers only forward to the blocking pool; the tests call the
    // synchronous implementations directly.
    use super::{
        fs_copy_sync as fs_copy, fs_create_sync as fs_create,
        fs_delete_to_trash_sync as fs_delete_to_trash, fs_rename_sync as fs_rename,
    };

    use super::super::test_support::{path_str, temp_dir};

    /// A folder that is deliberately not registered as a workspace.
    fn outside_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lume-fsx-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    #[cfg(unix)]
    fn rename_moves_a_symlink_itself_not_its_target() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("rename-link");
        let outside = outside_dir("rename-link-outside");
        fs::write(root.join("target.md"), "target").unwrap();
        fs::write(outside.join("far.md"), "far").unwrap();
        symlink("target.md", root.join("link.md")).unwrap();
        symlink(outside.join("far.md"), root.join("far-link.md")).unwrap();
        symlink(&root, root.join("self")).unwrap();

        let renamed = fs_rename(
            path_str(&root.join("link.md")),
            path_str(&root.join("renamed.md")),
        )
        .unwrap();
        assert!(renamed.is_symlink);
        assert_eq!(renamed.rel_path, "renamed.md");
        assert!(fs::symlink_metadata(root.join("link.md")).is_err());
        assert_eq!(
            fs::read_to_string(root.join("renamed.md")).unwrap(),
            "target"
        );
        assert_eq!(
            fs::read_to_string(root.join("target.md")).unwrap(),
            "target"
        );

        // The link lives in the workspace even though its target does not.
        let far = fs_rename(
            path_str(&root.join("far-link.md")),
            path_str(&root.join("far.md")),
        )
        .unwrap();
        assert_eq!(far.rel_path, "far.md");
        assert_eq!(fs::read_to_string(outside.join("far.md")).unwrap(), "far");

        // A link to the workspace root is not the root itself.
        fs_rename(path_str(&root.join("self")), path_str(&root.join("me"))).unwrap();
        assert!(fs::symlink_metadata(root.join("me"))
            .unwrap()
            .file_type()
            .is_symlink());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn renames_that_only_change_letter_case_are_allowed() {
        let root = temp_dir("rename-case");
        fs::write(root.join("readme.md"), "hello").unwrap();
        let renamed = fs_rename(
            path_str(&root.join("readme.md")),
            path_str(&root.join("README.md")),
        )
        .unwrap();
        assert_eq!(renamed.name, "README.md");
        assert_eq!(renamed.rel_path, "README.md");
        let names: Vec<String> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["README.md".to_string()]);
        assert_eq!(fs::read_to_string(root.join("README.md")).unwrap(), "hello");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn git_checks_ignore_letter_case() {
        let root = temp_dir("git-case");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/HEAD"), "ref").unwrap();
        assert!(validate_entry_name(".GIT").is_err());
        assert!(validate_entry_name(".Git").is_err());
        assert!(path_has_git_component(Path::new("/ws/.GIT/config")));
        // On the default case-insensitive macOS volume ".GIT" is the .git folder.
        assert!(fs_delete_to_trash(path_str(&root.join(".GIT"))).is_err());
        assert!(fs_rename(
            path_str(&root.join(".GIT/HEAD")),
            path_str(&root.join("HEAD"))
        )
        .is_err());
        assert!(root.join(".git/HEAD").is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_grants_do_not_allow_file_operations() {
        let root = temp_dir("ops-grant");
        let outside = outside_dir("ops-grant-outside");
        let granted = outside.join("print.go");
        fs::write(&granted, "package fmt").unwrap();
        crate::files::scope::grant_read(&granted);

        assert!(fs_copy(path_str(&granted), path_str(&root), None).is_err());
        assert!(fs_rename(path_str(&granted), path_str(&root.join("print.go"))).is_err());
        assert!(fs_delete_to_trash(path_str(&granted)).is_err());
        assert!(granted.is_file());
        assert!(!root.join("print.go").exists());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    #[cfg(unix)]
    fn hard_links_are_not_mistaken_for_case_renames() {
        let root = temp_dir("rename-hardlink");
        fs::write(root.join("a.md"), "x").unwrap();
        fs::hard_link(root.join("a.md"), root.join("b.md")).unwrap();
        let error =
            fs_rename(path_str(&root.join("a.md")), path_str(&root.join("b.md"))).unwrap_err();
        assert!(error.contains("已存在"), "unexpected error: {error}");
        assert!(root.join("a.md").is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn creates_files_and_folders_inside_scope() {
        let root = temp_dir("create");
        let file = fs_create(path_str(&root.join("notes.md")), "file".into()).unwrap();
        assert_eq!(file.kind, "file");
        assert_eq!(file.name, "notes.md");
        assert_eq!(file.rel_path, "notes.md");
        assert!(root.join("notes.md").is_file());
        assert_eq!(fs::metadata(root.join("notes.md")).unwrap().len(), 0);

        let dir = fs_create(path_str(&root.join("drafts")), "dir".into()).unwrap();
        assert_eq!(dir.kind, "dir");
        assert_eq!(dir.rel_path, "drafts");
        assert!(root.join("drafts").is_dir());

        // Nested creation needs the parent to exist already.
        assert!(fs_create(path_str(&root.join("drafts/deep")), "dir".into()).is_ok());
        let nested = fs_create(path_str(&root.join("drafts/deep/todo.md")), "file".into()).unwrap();
        assert_eq!(nested.rel_path, "drafts/deep/todo.md");

        // Hidden files are allowed, .git and invalid names are not.
        assert!(fs_create(path_str(&root.join(".env")), "file".into()).is_ok());
        assert!(fs_create(path_str(&root.join(".git")), "dir".into()).is_err());
        assert!(fs_create(path_str(&root.join(".git/config")), "file".into()).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_duplicate_targets_and_invalid_names() {
        let root = temp_dir("duplicate");
        fs_create(path_str(&root.join("taken.md")), "file".into()).unwrap();
        let duplicate = fs_create(path_str(&root.join("taken.md")), "file".into()).unwrap_err();
        assert!(
            duplicate.contains("已存在"),
            "unexpected error: {duplicate}"
        );
        // A folder cannot shadow an existing file and vice versa.
        assert!(fs_create(path_str(&root.join("taken.md")), "dir".into()).is_err());
        fs_create(path_str(&root.join("folder")), "dir".into()).unwrap();
        assert!(fs_create(path_str(&root.join("folder")), "file".into()).is_err());
        assert!(fs_create(path_str(&root.join("thing")), "socket".into()).is_err());

        assert!(validate_entry_name("").is_err());
        assert!(validate_entry_name(".").is_err());
        assert!(validate_entry_name("..").is_err());
        assert!(validate_entry_name("a/b").is_err());
        assert!(validate_entry_name(".git").is_err());
        assert!(validate_entry_name("with\0nul").is_err());
        assert!(validate_entry_name("normal name.md").is_ok());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn renames_and_moves_entries_inside_scope() {
        let root = temp_dir("rename");
        fs_create(path_str(&root.join("docs")), "dir".into()).unwrap();
        fs_create(path_str(&root.join("note.md")), "file".into()).unwrap();
        fs::write(root.join("note.md"), "hello").unwrap();

        let moved = fs_rename(
            path_str(&root.join("note.md")),
            path_str(&root.join("docs/note.md")),
        )
        .unwrap();
        assert_eq!(
            moved.path,
            dunce::canonicalize(root.join("docs/note.md"))
                .unwrap()
                .to_string_lossy()
        );
        assert_eq!(moved.rel_path, "docs/note.md");
        assert!(!root.join("note.md").exists());
        assert_eq!(
            fs::read_to_string(root.join("docs/note.md")).unwrap(),
            "hello"
        );

        // Renaming a folder carries its contents.
        fs_rename(
            path_str(&root.join("docs")),
            path_str(&root.join("reference")),
        )
        .unwrap();
        assert!(root.join("reference/note.md").is_file());
        assert!(!root.join("docs").exists());

        // Renaming to the same path is a harmless no-op.
        let same = fs_rename(
            path_str(&root.join("reference/note.md")),
            path_str(&root.join("reference/note.md")),
        )
        .unwrap();
        assert_eq!(same.rel_path, "reference/note.md");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn moves_between_registered_workspace_roots() {
        let first = temp_dir("move-source");
        let second = temp_dir("move-target");
        fs::write(first.join("shared.md"), "shared").unwrap();
        let result = fs_rename(
            path_str(&first.join("shared.md")),
            path_str(&second.join("shared.md")),
        )
        .unwrap();
        assert_eq!(result.rel_path, "shared.md");
        assert!(second.join("shared.md").is_file());
        assert!(!first.join("shared.md").exists());
        let _ = fs::remove_dir_all(&first);
        let _ = fs::remove_dir_all(&second);
    }

    #[test]
    fn rename_rejects_overwrite_roots_self_move_and_scope_escape() {
        let root = temp_dir("rename-guard");
        fs::write(root.join("one.md"), "one").unwrap();
        fs::write(root.join("two.md"), "two").unwrap();
        fs_create(path_str(&root.join("nested")), "dir".into()).unwrap();

        let overwrite = fs_rename(
            path_str(&root.join("one.md")),
            path_str(&root.join("two.md")),
        )
        .unwrap_err();
        assert!(
            overwrite.contains("已存在"),
            "unexpected error: {overwrite}"
        );
        assert_eq!(fs::read_to_string(root.join("two.md")).unwrap(), "two");

        let root_error =
            fs_rename(path_str(&root), path_str(&root.join("renamed-root"))).unwrap_err();
        assert!(
            root_error.contains("根目录"),
            "unexpected error: {root_error}"
        );

        let self_move = fs_rename(
            path_str(&root.join("nested")),
            path_str(&root.join("nested/inside")),
        )
        .unwrap_err();
        assert!(self_move.contains("自身"), "unexpected error: {self_move}");

        // Destination outside every registered workspace.
        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-rename-outside-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        let escape = fs_rename(
            path_str(&root.join("one.md")),
            path_str(&outside.join("one.md")),
        )
        .unwrap_err();
        assert!(escape.contains("outside"), "unexpected error: {escape}");
        assert!(root.join("one.md").is_file());

        // Source outside scope is refused too.
        fs::write(outside.join("secret.md"), "secret").unwrap();
        assert!(fs_rename(
            path_str(&outside.join("secret.md")),
            path_str(&root.join("secret.md")),
        )
        .is_err());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn create_and_rename_reject_paths_outside_scope() {
        let root = temp_dir("write-guard");
        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-create-outside-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();

        let created = fs_create(path_str(&outside.join("escape.md")), "file".into()).unwrap_err();
        assert!(created.contains("outside"), "unexpected error: {created}");
        assert!(!outside.join("escape.md").exists());
        assert!(fs_create(path_str(&root.join("ok.md")), "file".into()).is_ok());

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn delete_to_trash_rejects_roots_and_git_contents() {
        let root = temp_dir("trash-guard");
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::write(root.join(".git/objects/loose"), "x").unwrap();
        fs::write(root.join("keep.md"), "keep").unwrap();

        let root_error = fs_delete_to_trash(path_str(&root)).unwrap_err();
        assert!(
            root_error.contains("根目录"),
            "unexpected error: {root_error}"
        );
        let git_error = fs_delete_to_trash(path_str(&root.join(".git"))).unwrap_err();
        assert!(git_error.contains(".git"), "unexpected error: {git_error}");
        let nested_git =
            fs_delete_to_trash(path_str(&root.join(".git/objects/loose"))).unwrap_err();
        assert!(
            nested_git.contains(".git"),
            "unexpected error: {nested_git}"
        );
        assert!(root.join("keep.md").is_file());

        // Missing paths fail before touching the Trash.
        assert!(fs_delete_to_trash(path_str(&root.join("missing.md"))).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copies_files_and_generates_names_inside_scope() {
        let root = temp_dir("copy-file");
        let dest = root.join("backup");
        fs::create_dir_all(&dest).unwrap();
        fs::write(root.join("note.md"), "hello").unwrap();

        let copied = fs_copy(path_str(&root.join("note.md")), path_str(&dest), None).unwrap();
        assert_eq!(copied.name, "note.md");
        assert_eq!(copied.kind, "file");
        assert_eq!(copied.rel_path, "backup/note.md");
        assert_eq!(fs::read_to_string(dest.join("note.md")).unwrap(), "hello");
        // Copy, not move: the source is untouched.
        assert_eq!(fs::read_to_string(root.join("note.md")).unwrap(), "hello");

        // An explicit name is what the explorer uses for "note copy.md" conflicts.
        let renamed = fs_copy(
            path_str(&root.join("note.md")),
            path_str(&dest),
            Some("note copy.md".into()),
        )
        .unwrap();
        assert_eq!(renamed.name, "note copy.md");
        assert_eq!(renamed.rel_path, "backup/note copy.md");
        assert!(dest.join("note copy.md").is_file());

        // Duplicates are still rejected, and invalid override names never reach disk.
        let duplicate = fs_copy(
            path_str(&root.join("note.md")),
            path_str(&dest),
            Some("note copy.md".into()),
        )
        .unwrap_err();
        assert!(
            duplicate.contains("已存在"),
            "unexpected error: {duplicate}"
        );
        assert!(fs_copy(
            path_str(&root.join("note.md")),
            path_str(&dest),
            Some("a/b".into())
        )
        .is_err());
        assert!(fs_copy(
            path_str(&root.join("note.md")),
            path_str(&dest),
            Some(".git".into())
        )
        .is_err());
        // A destination folder that does not exist is refused.
        assert!(fs_copy(
            path_str(&root.join("note.md")),
            path_str(&root.join("missing")),
            None
        )
        .is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copies_folders_recursively_and_skips_git_metadata() {
        let root = temp_dir("copy-dir");
        fs::create_dir_all(root.join("docs/guide/deep")).unwrap();
        fs::write(root.join("docs/README.md"), "top").unwrap();
        fs::write(root.join("docs/guide/intro.md"), "intro").unwrap();
        fs::write(root.join("docs/guide/deep/tail.md"), "tail").unwrap();
        fs::create_dir_all(root.join("docs/.git/objects")).unwrap();
        fs::write(root.join("docs/.git/HEAD"), "ref").unwrap();
        let dest = root.join("backup");
        fs::create_dir_all(&dest).unwrap();

        let copied = fs_copy(path_str(&root.join("docs")), path_str(&dest), None).unwrap();
        assert_eq!(copied.kind, "dir");
        assert_eq!(copied.name, "docs");
        assert_eq!(copied.rel_path, "backup/docs");
        assert_eq!(
            fs::read_to_string(dest.join("docs/README.md")).unwrap(),
            "top"
        );
        assert_eq!(
            fs::read_to_string(dest.join("docs/guide/intro.md")).unwrap(),
            "intro"
        );
        assert_eq!(
            fs::read_to_string(dest.join("docs/guide/deep/tail.md")).unwrap(),
            "tail"
        );
        assert!(dest.join("docs/guide/deep").is_dir());
        // Nested Git metadata is never cloned.
        assert!(!dest.join("docs/.git").exists());
        // The source tree is untouched.
        assert!(root.join("docs/guide/deep/tail.md").is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(unix)]
    fn copy_preserves_file_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("copy-perms");
        let dest = root.join("out");
        fs::create_dir_all(&dest).unwrap();
        fs::write(root.join("script.sh"), "#!/bin/sh\n").unwrap();
        fs::set_permissions(root.join("script.sh"), fs::Permissions::from_mode(0o750)).unwrap();
        fs_copy(path_str(&root.join("script.sh")), path_str(&dest), None).unwrap();
        let mode = fs::metadata(dest.join("script.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o750);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_rejects_roots_self_descendants_and_scope_escapes() {
        let root = temp_dir("copy-guard");
        fs::create_dir_all(root.join("docs/inner")).unwrap();
        fs::write(root.join("docs/note.md"), "x").unwrap();

        let into_self = fs_copy(
            path_str(&root.join("docs")),
            path_str(&root.join("docs/inner")),
            None,
        )
        .unwrap_err();
        assert!(into_self.contains("自身"), "unexpected error: {into_self}");
        assert!(!root.join("docs/inner/docs").exists());

        let root_copy = fs_copy(path_str(&root), path_str(&root.join("docs")), None).unwrap_err();
        assert!(
            root_copy.contains("根目录"),
            "unexpected error: {root_copy}"
        );

        let outside = std::env::temp_dir().join(format!(
            "lume-fsx-copy-outside-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&outside);
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.md"), "secret").unwrap();

        let escape_dest = fs_copy(
            path_str(&root.join("docs/note.md")),
            path_str(&outside),
            None,
        )
        .unwrap_err();
        assert!(
            escape_dest.contains("outside"),
            "unexpected error: {escape_dest}"
        );
        assert!(!outside.join("note.md").exists());
        let escape_source = fs_copy(
            path_str(&outside.join("secret.md")),
            path_str(&root.join("docs")),
            None,
        )
        .unwrap_err();
        assert!(
            escape_source.contains("outside"),
            "unexpected error: {escape_source}"
        );
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn copy_rejects_git_paths() {
        let root = temp_dir("copy-git");
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::write(root.join(".git/objects/loose"), "x").unwrap();
        fs::create_dir_all(root.join("out")).unwrap();

        let git_source = fs_copy(
            path_str(&root.join(".git/objects/loose")),
            path_str(&root.join("out")),
            None,
        )
        .unwrap_err();
        assert!(
            git_source.contains(".git"),
            "unexpected error: {git_source}"
        );
        assert!(!root.join("out/loose").exists());

        let git_destination = fs_copy(
            path_str(&root.join("out")),
            path_str(&root.join(".git")),
            None,
        )
        .unwrap_err();
        assert!(
            git_destination.contains(".git"),
            "unexpected error: {git_destination}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copies_between_registered_workspace_roots() {
        let first = temp_dir("copy-root-a");
        let second = temp_dir("copy-root-b");
        fs::create_dir_all(first.join("pkg/src")).unwrap();
        fs::write(first.join("pkg/src/lib.rs"), "pub fn a() {}").unwrap();

        let file = fs_copy(
            path_str(&first.join("pkg/src/lib.rs")),
            path_str(&second),
            None,
        )
        .unwrap();
        assert_eq!(file.rel_path, "lib.rs");
        assert_eq!(
            fs::read_to_string(second.join("lib.rs")).unwrap(),
            "pub fn a() {}"
        );

        let folder = fs_copy(path_str(&first.join("pkg")), path_str(&second), None).unwrap();
        assert_eq!(folder.rel_path, "pkg");
        assert_eq!(
            fs::read_to_string(second.join("pkg/src/lib.rs")).unwrap(),
            "pub fn a() {}"
        );
        let _ = fs::remove_dir_all(&first);
        let _ = fs::remove_dir_all(&second);
    }
}
