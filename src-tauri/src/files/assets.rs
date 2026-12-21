//! Markdown assets: pasted image data and dropped or picked files land in an
//! `assets/` folder next to the document, and the editor links them by a
//! path relative to the document.
//!
//! Writes stay inside the opened workspaces (the document must be in one, and
//! an existing `assets` entry must resolve inside one too). A source outside
//! the workspaces may only be read when the user explicitly dropped it
//! (`clipboard::is_drop_granted`) or picked it in the native dialog. Nothing is
//! ever overwritten: names get a numeric suffix. Undo may only remove files
//! this session created.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::Serialize;

const ASSET_DIR: &str = "assets";
const WRITE_LIMIT: usize = 64 * 1024 * 1024;
const IMPORT_LIMIT: u64 = 1024 * 1024 * 1024;
const MAX_SUFFIX: u32 = 9999;
/// Error text returned when the source is outside the workspaces and the
/// caller did not allow copying yet; the editor then asks the user.
pub(crate) const NEEDS_COPY: &str = "LUME_ASSET_NEEDS_COPY";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AssetResult {
    /// Absolute path of the asset on disk.
    pub path: String,
    /// Path relative to the document's folder, with "/" separators.
    pub relative: String,
    /// True when this call created the file, so Undo may remove it.
    pub created: bool,
}

#[derive(Default)]
struct Session {
    created_files: HashSet<PathBuf>,
    created_dirs: HashSet<PathBuf>,
    picked: HashSet<PathBuf>,
}

fn session() -> MutexGuard<'static, Session> {
    static SESSION: OnceLock<Mutex<Session>> = OnceLock::new();
    SESSION
        .get_or_init(|| Mutex::new(Session::default()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Canonical folder of a document that lives inside an opened workspace.
fn doc_dir(doc_path: &str) -> Result<PathBuf, String> {
    let raw = doc_path.trim();
    if raw.is_empty() {
        return Err("需要提供文档路径".into());
    }
    let doc = dunce::canonicalize(raw).map_err(|e| format!("无法访问该文档（{e}）"))?;
    if !doc.is_file() {
        return Err("文档路径不是文件".into());
    }
    crate::files::scope::require_workspace(&doc)?;
    doc.parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "无法确定文档所在文件夹".to_string())
}

/// The document's assets folder, created on demand. An existing entry must be
/// a folder (a symlinked one must still resolve inside a workspace).
fn ensure_assets_dir(dir: &Path) -> Result<PathBuf, String> {
    let assets = dir.join(ASSET_DIR);
    match fs::symlink_metadata(&assets) {
        Ok(_) => {
            let canonical =
                dunce::canonicalize(&assets).map_err(|e| format!("无法访问 assets 文件夹（{e}）"))?;
            if !canonical.is_dir() {
                return Err("assets 已存在且不是文件夹".into());
            }
            crate::files::scope::require_workspace(&canonical)?;
            Ok(canonical)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(&assets).map_err(|e| format!("无法创建 assets 文件夹（{e}）"))?;
            session().created_dirs.insert(assets.clone());
            Ok(assets)
        }
        Err(error) => Err(format!("无法访问 assets 文件夹（{error}）")),
    }
}

/// Drop a folder this session created when the first write into it failed.
fn forget_empty_dir(dir: &Path) {
    let mut state = session();
    if state.created_dirs.contains(dir) && fs::remove_dir(dir).is_ok() {
        state.created_dirs.remove(dir);
    }
}

fn validate_name(name: &str) -> Result<(), String> {
    let invalid = name.is_empty()
        || name == "."
        || name == ".."
        || name.len() > 255
        || name.contains(['/', '\\', '\0', ':']);
    if invalid {
        Err("文件名无效".into())
    } else {
        Ok(())
    }
}

/// "name.ext" for the first try, then "name-2.ext", "name-3.ext"…
fn candidate(name: &str, attempt: u32) -> String {
    if attempt <= 1 {
        return name.to_string();
    }
    match name.rfind('.') {
        Some(dot) if dot > 0 => format!("{}-{}{}", &name[..dot], attempt, &name[dot..]),
        _ => format!("{name}-{attempt}"),
    }
}

/// Create a new file under a free name. create_new is atomic and does not
/// follow a symlink at the target, so an existing entry is never replaced.
fn create_free(dir: &Path, name: &str) -> Result<(File, PathBuf), String> {
    for attempt in 1..=MAX_SUFFIX {
        let path = dir.join(candidate(name, attempt));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((file, path)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("无法创建文件（{error}）")),
        }
    }
    Err("没有可用的文件名".into())
}

/// Relative path from one canonical folder to a canonical target.
fn relative_to(base: &Path, target: &Path) -> String {
    let base: Vec<_> = base.components().collect();
    let target: Vec<_> = target.components().collect();
    let common = base
        .iter()
        .zip(target.iter())
        .take_while(|(left, right)| left == right)
        .count();
    let mut parts: Vec<String> = vec!["..".to_string(); base.len() - common];
    parts.extend(
        target[common..]
            .iter()
            .map(|part| part.as_os_str().to_string_lossy().into_owned()),
    );
    parts.join("/")
}

fn result(dir: &Path, path: &Path, created: bool) -> AssetResult {
    AssetResult {
        path: path.to_string_lossy().into_owned(),
        relative: relative_to(dir, path),
        created,
    }
}

/// Save pasted bytes as a new file in the document's assets folder.
pub(crate) fn write_asset(doc_path: &str, file_name: &str, bytes: &[u8]) -> Result<AssetResult, String> {
    if bytes.is_empty() {
        return Err("没有可保存的数据".into());
    }
    if bytes.len() > WRITE_LIMIT {
        return Err(format!("图片过大，上限为 {} MiB", WRITE_LIMIT / (1024 * 1024)));
    }
    let name = file_name.trim();
    validate_name(name)?;
    let dir = doc_dir(doc_path)?;
    let assets = ensure_assets_dir(&dir)?;
    let (mut file, path) = create_free(&assets, name).inspect_err(|_| forget_empty_dir(&assets))?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&path);
        forget_empty_dir(&assets);
        return Err(format!("无法写入文件（{error}）"));
    }
    session().created_files.insert(path.clone());
    crate::git::worktree_cache_invalidate_paths([path.as_path()]);
    Ok(result(&dir, &path, true))
}

/// Link a file into the document. A file inside a workspace is linked where it
/// is; one outside is copied into assets/ (only for an explicit drop, pick or
/// pasteboard file, and only when allow_copy is set, otherwise NEEDS_COPY is
/// returned). `granted` answers whether the user handed over that source.
pub(crate) fn import_asset(
    doc_path: &str,
    source_path: &str,
    allow_copy: bool,
    granted: impl FnOnce(&Path) -> bool,
) -> Result<AssetResult, String> {
    let raw = source_path.trim();
    let source_raw = PathBuf::from(raw);
    if raw.is_empty() || !source_raw.is_absolute() {
        return Err("源路径必须是绝对路径".into());
    }
    let dir = doc_dir(doc_path)?;
    let source = dunce::canonicalize(&source_raw).map_err(|e| format!("无法访问该文件（{e}）"))?;
    if !source.is_file() {
        return Err("只能插入文件，不能插入文件夹".into());
    }
    if crate::files::scope::is_in_workspace(&source) {
        return Ok(result(&dir, &source, false));
    }
    let picked = session().picked.contains(&source);
    if !picked && !granted(&source_raw) {
        return Err("This file is outside the opened workspaces".into());
    }
    if !allow_copy {
        return Err(NEEDS_COPY.into());
    }
    let size = fs::metadata(&source).map(|m| m.len()).unwrap_or(0);
    if size > IMPORT_LIMIT {
        return Err("文件过大，无法复制到 assets".into());
    }
    let name = source_raw
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(|| "需要提供名称".to_string())?;
    validate_name(&name)?;
    let mut input = File::open(&source).map_err(|e| format!("无法读取该文件（{e}）"))?;
    let assets = ensure_assets_dir(&dir)?;
    let (mut file, path) = create_free(&assets, &name).inspect_err(|_| forget_empty_dir(&assets))?;
    if let Err(error) = io::copy(&mut input, &mut file).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&path);
        forget_empty_dir(&assets);
        return Err(format!("无法复制文件（{error}）"));
    }
    session().created_files.insert(path.clone());
    crate::git::worktree_cache_invalidate_paths([path.as_path()]);
    Ok(result(&dir, &path, true))
}

/// Undo: delete a file this session created, and its assets folder when this
/// session created that too and it is now empty.
pub(crate) fn remove_asset(path: &str) -> Result<(), String> {
    let path = PathBuf::from(path.trim());
    let mut state = session();
    if !state.created_files.contains(&path) {
        return Err("只能撤销本次会话创建的文件".into());
    }
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("无法删除文件（{error}）")),
    }
    state.created_files.remove(&path);
    crate::git::worktree_cache_invalidate_paths([path.as_path()]);
    if let Some(parent) = path.parent() {
        if state.created_dirs.contains(parent) && fs::remove_dir(parent).is_ok() {
            state.created_dirs.remove(parent);
        }
    }
    Ok(())
}

fn header(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let value = request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("缺少参数 {name}"))?;
    percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .map(|text| text.into_owned())
        .map_err(|_| format!("参数 {name} 不是 UTF-8"))
}

/// Raw-body command: the image bytes are the request body; the document path
/// and file name travel percent-encoded in the x-doc-path and x-file-name
/// headers (a JSON number array would quadruple a screenshot's size).
#[tauri::command]
pub async fn md_asset_write(request: tauri::ipc::Request<'_>) -> Result<AssetResult, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要图片数据".into());
    };
    let bytes = bytes.clone();
    let doc_path = header(&request, "x-doc-path")?;
    let file_name = header(&request, "x-file-name")?;
    crate::blocking::run(move || write_asset(&doc_path, &file_name, &bytes)).await
}

#[tauri::command]
pub async fn md_asset_import(
    app: tauri::AppHandle,
    doc_path: String,
    source_path: String,
    allow_copy: bool,
) -> Result<AssetResult, String> {
    // Off the main thread: the grant check reads NSPasteboard on it.
    crate::blocking::run(move || {
        import_asset(&doc_path, &source_path, allow_copy, |source| {
            crate::files::clipboard::is_import_granted(&app, source)
        })
    })
    .await
}

#[tauri::command]
pub async fn md_asset_remove(path: String) -> Result<(), String> {
    crate::blocking::run(move || remove_asset(&path)).await
}

/// Native file picker for the toolbar. The picked file is granted for one
/// md_asset_import (the user chose it explicitly), like a Finder drop.
#[tauri::command]
pub async fn md_asset_pick(
    app: tauri::AppHandle,
    doc_path: String,
    title: Option<String>,
    images_only: bool,
) -> Result<Option<String>, String> {
    crate::blocking::run(move || {
        use tauri_plugin_dialog::DialogExt;
        let mut builder = app.dialog().file();
        if let Some(title) = title {
            builder = builder.set_title(title);
        }
        if let Some(dir) = Path::new(doc_path.trim()).parent() {
            builder = builder.set_directory(dir);
        }
        if images_only {
            builder = builder.add_filter(
                "Images",
                &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "tif", "tiff", "heic"],
            );
        }
        let Some(picked) = builder.blocking_pick_file() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|error| error.to_string())?;
        if let Ok(canonical) = dunce::canonicalize(&path) {
            session().picked.insert(canonical);
        }
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::test_support::{path_str, temp_dir};

    fn doc_in(root: &Path) -> PathBuf {
        let doc = root.join("notes").join("readme.md");
        fs::create_dir_all(doc.parent().unwrap()).unwrap();
        fs::write(&doc, "# hi").unwrap();
        doc
    }

    #[test]
    fn pasted_data_gets_a_free_name_in_assets_and_never_overwrites() {
        let root = temp_dir("asset-write");
        let doc = doc_in(&root);
        let first = write_asset(&path_str(&doc), "image-20261126-131200.png", b"one").unwrap();
        assert_eq!(first.relative, "assets/image-20261126-131200.png");
        assert!(first.created);
        let second = write_asset(&path_str(&doc), "image-20261126-131200.png", b"two").unwrap();
        assert_eq!(second.relative, "assets/image-20261126-131200-2.png");
        assert_eq!(fs::read(&first.path).unwrap(), b"one");
        assert!(write_asset(&path_str(&doc), "../evil.png", b"x").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn undo_removes_only_session_files_and_the_folder_it_created() {
        let root = temp_dir("asset-undo");
        let doc = doc_in(&root);
        let other = root.join("notes").join("keep.png");
        fs::write(&other, "keep").unwrap();
        assert!(remove_asset(&path_str(&other)).is_err());
        assert!(other.exists());
        let made = write_asset(&path_str(&doc), "shot.png", b"x").unwrap();
        remove_asset(&made.path).unwrap();
        assert!(!Path::new(&made.path).exists());
        assert!(!root.join("notes").join("assets").exists());
        assert!(remove_asset(&made.path).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn workspace_files_are_linked_in_place_and_outside_files_need_a_grant() {
        let root = temp_dir("asset-import");
        let doc = doc_in(&root);
        let inside = root.join("pics").join("my cat.png");
        fs::create_dir_all(inside.parent().unwrap()).unwrap();
        fs::write(&inside, "cat").unwrap();
        let none = |_: &Path| false;
        let linked = import_asset(&path_str(&doc), &path_str(&inside), false, none).unwrap();
        assert_eq!(linked.relative, "../pics/my cat.png");
        assert!(!linked.created);

        let outside_dir = std::env::temp_dir().join(format!("lume-asset-out-{}", std::process::id()));
        fs::create_dir_all(&outside_dir).unwrap();
        let outside = outside_dir.join("photo.jpg");
        fs::write(&outside, "jpg").unwrap();
        // Not dropped, picked or on the pasteboard: refused even with allow_copy.
        assert!(import_asset(&path_str(&doc), &path_str(&outside), true, none).is_err());
        // Granted by the pasteboard / drop check.
        let pasted = import_asset(&path_str(&doc), &path_str(&outside), true, |_: &Path| true).unwrap();
        assert_eq!(pasted.relative, "assets/photo.jpg");
        session().picked.insert(dunce::canonicalize(&outside).unwrap());
        assert_eq!(import_asset(&path_str(&doc), &path_str(&outside), false, none).unwrap_err(), NEEDS_COPY);
        let copied = import_asset(&path_str(&doc), &path_str(&outside), true, none).unwrap();
        assert_eq!(copied.relative, "assets/photo-2.jpg");
        assert!(copied.created);
        let again = import_asset(&path_str(&doc), &path_str(&outside), true, none).unwrap();
        assert_eq!(again.relative, "assets/photo-3.jpg");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn documents_outside_the_workspace_cannot_receive_assets() {
        let outside_dir = std::env::temp_dir().join(format!("lume-asset-doc-{}", std::process::id()));
        fs::create_dir_all(&outside_dir).unwrap();
        let doc = outside_dir.join("a.md");
        fs::write(&doc, "x").unwrap();
        assert!(write_asset(&path_str(&doc), "x.png", b"x").is_err());
        assert!(!outside_dir.join("assets").exists());
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn relative_paths_and_candidates() {
        assert_eq!(relative_to(Path::new("/a/b"), Path::new("/a/b/assets/x.png")), "assets/x.png");
        assert_eq!(relative_to(Path::new("/a/b"), Path::new("/a/c/x.png")), "../c/x.png");
        assert_eq!(candidate("x.tar.gz", 3), "x.tar-3.gz");
        assert_eq!(candidate(".env", 2), ".env-2");
        assert_eq!(candidate("Makefile", 2), "Makefile-2");
    }
}
