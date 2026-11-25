//! Diffs for the working tree and for individual commits.

use git2::{DiffFindOptions, DiffOptions, Oid, Repository, Status, Tree};
use std::fs;
use std::io::Read;
use std::path::Path;

use super::repo::{
    abs_path, canonical_workdir, clean_relative_path, delta_paths, delta_status, is_binary_bytes,
    open_repo, path_string, read_commit_blob, repo_path, resolve_commit, text_side,
    workspace_prefix, MAX_DIFF_BYTES,
};
use super::GitDiff;

#[tauri::command]
pub async fn git_worktree_diff(
    workspace_path: String,
    rel_path: String,
) -> Result<GitDiff, String> {
    crate::blocking::run(move || git_worktree_diff_sync(workspace_path, rel_path)).await
}

pub(crate) fn git_worktree_diff_sync(
    workspace_path: String,
    rel_path: String,
) -> Result<GitDiff, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    // This command reads the file from disk, so the path gets the same checks
    // as the write commands: no absolute paths and no ".." out of the workspace.
    let rel_path = clean_relative_path(&rel_path)?;
    let repo_relative = repo_path(&prefix, &rel_path);
    if repo_relative.is_empty() {
        return Err("No file path was given".into());
    }
    let absolute = abs_path(&workspace, &rel_path);

    let old_bytes = head_blob_bytes(&repo, &repo_relative);
    let new_bytes = if parent_is_inside(&workspace, &absolute) {
        read_worktree(&absolute)
    } else {
        // A symlinked folder leading out of the workspace; git never tracks
        // paths behind a symlink, so there is nothing to show from disk.
        None
    };
    if old_bytes.is_none() && new_bytes.is_none() {
        // Submodules live in the tree as commit links and on disk as folders;
        // there is no text to show, but they are still valid changed entries.
        if absolute.is_dir() || head_entry_is_gitlink(&repo, &repo_relative) {
            return Ok(build_diff(
                path_string(&absolute),
                None,
                None,
                None,
                "modified",
            ));
        }
        return Err("This file does not exist in the working tree or in HEAD".into());
    }

    let status = worktree_status_for(
        &repo,
        &repo_relative,
        old_bytes.is_some(),
        new_bytes.is_some(),
    );
    let path = path_string(&absolute);
    Ok(build_diff(path, None, old_bytes, new_bytes, &status))
}

fn head_entry_is_gitlink(repo: &Repository, repo_relative: &str) -> bool {
    repo.head()
        .ok()
        .and_then(|head| head.peel_to_tree().ok())
        .and_then(|tree| tree.get_path(Path::new(repo_relative)).ok())
        .map(|entry| entry.kind() == Some(git2::ObjectType::Commit))
        .unwrap_or(false)
}

fn head_blob_bytes(repo: &Repository, repo_relative: &str) -> Option<Vec<u8>> {
    let head = repo.head().ok()?;
    let tree = head.peel_to_tree().ok()?;
    let entry = tree.get_path(Path::new(repo_relative)).ok()?;
    read_commit_blob(repo, entry.id())
}

fn parent_is_inside(workspace: &Path, absolute: &Path) -> bool {
    absolute
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok())
        .map(|parent| parent.starts_with(workspace))
        .unwrap_or(false)
}

/// Worktree content as git sees it. A symlink is its target path, not the file
/// it points to (following it read files outside the workspace), and anything
/// that is not a regular file has no content (opening a FIFO blocked the
/// worker thread forever).
fn read_worktree(path: &Path) -> Option<Vec<u8>> {
    let file_type = fs::symlink_metadata(path).ok()?.file_type();
    if file_type.is_symlink() {
        let target = fs::read_link(path).ok()?;
        return Some(path_string(&target).into_bytes());
    }
    if !file_type.is_file() {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut buffer = Vec::new();
    let _ = file.take(MAX_DIFF_BYTES as u64).read_to_end(&mut buffer);
    Some(buffer)
}

fn worktree_status_for(
    repo: &Repository,
    repo_relative: &str,
    has_old: bool,
    has_new: bool,
) -> String {
    if !has_new {
        return "deleted".into();
    }
    let status = repo
        .status_file(Path::new(repo_relative))
        .unwrap_or_else(|_| Status::empty());
    if status.is_conflicted() {
        return "conflicted".into();
    }
    if !has_old {
        // Match the status list: a staged new file is "added", not untracked.
        return if status.is_index_new() {
            "added"
        } else {
            "untracked"
        }
        .into();
    }
    if status.is_index_deleted() || status.is_wt_deleted() {
        return "deleted".into();
    }
    if status.is_index_renamed() || status.is_wt_renamed() {
        return "renamed".into();
    }
    if status.is_index_new() || status.is_wt_new() {
        return "added".into();
    }
    "modified".into()
}

fn build_diff(
    path: String,
    old_path: Option<String>,
    old_bytes: Option<Vec<u8>>,
    new_bytes: Option<Vec<u8>>,
    status: &str,
) -> GitDiff {
    let old = old_bytes.unwrap_or_default();
    let new = new_bytes.unwrap_or_default();
    let binary = is_binary_bytes(&old) || is_binary_bytes(&new);
    if binary {
        GitDiff {
            path,
            old_path,
            original: String::new(),
            modified: String::new(),
            binary: true,
            status: status.to_string(),
        }
    } else {
        GitDiff {
            path,
            old_path,
            original: text_side(&old),
            modified: text_side(&new),
            binary: false,
            status: status.to_string(),
        }
    }
}

#[tauri::command]
pub async fn git_commit_diff(
    workspace_path: String,
    commit_id: String,
    rel_path: String,
) -> Result<GitDiff, String> {
    crate::blocking::run(move || git_commit_diff_sync(workspace_path, commit_id, rel_path)).await
}

pub(crate) fn git_commit_diff_sync(
    workspace_path: String,
    commit_id: String,
    rel_path: String,
) -> Result<GitDiff, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let commit = resolve_commit(&repo, &commit_id)?;
    let new_tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let old_tree = commit.parent(0).ok().and_then(|parent| parent.tree().ok());

    // Workspace-relative first, as the IPC contract says. git_commit_detail
    // lists repository-relative paths, and a workspace nested inside the
    // repository hands those back here, so they are accepted as a fallback.
    let mut candidates = vec![repo_path(&prefix, &rel_path)];
    if !prefix.is_empty() {
        candidates.push(repo_path("", &rel_path));
    }
    for repo_relative in &candidates {
        if let Some(diff) =
            commit_path_diff(&repo, old_tree.as_ref(), &new_tree, &workdir, repo_relative)?
        {
            return Ok(diff);
        }
    }
    Err("This file is not part of the commit".into())
}

/// What one commit did to one path.
struct CommitChange {
    status: String,
    /// Source path of a rename or copy.
    old_path: Option<String>,
    old_oid: Oid,
    new_oid: Oid,
}

/// Find the change to `repo_relative` in a commit.
///
/// A diff limited to the path answers everything except additions and
/// deletions: only those can turn into renames or copies, which needs the
/// whole commit. Large commits used to pay for full rename detection on every
/// file the commit view or the patch export asked for.
fn find_commit_change(
    repo: &Repository,
    old_tree: Option<&Tree<'_>>,
    new_tree: &Tree<'_>,
    repo_relative: &str,
) -> Result<Option<CommitChange>, String> {
    let limited = tree_change(repo, old_tree, new_tree, repo_relative, true)?;
    match limited.as_ref().map(|change| change.status.as_str()) {
        Some("added") | Some("deleted") => {
            tree_change(repo, old_tree, new_tree, repo_relative, false)
        }
        _ => Ok(limited),
    }
}

fn tree_change(
    repo: &Repository,
    old_tree: Option<&Tree<'_>>,
    new_tree: &Tree<'_>,
    repo_relative: &str,
    limit_to_path: bool,
) -> Result<Option<CommitChange>, String> {
    let mut options = DiffOptions::new();
    options
        .include_typechange(true)
        .include_unmodified(false)
        .ignore_submodules(false);
    if limit_to_path {
        // Literal match: the path is a file name, not a pattern.
        options.pathspec(repo_relative).disable_pathspec_match(true);
    }
    let mut diff = repo
        .diff_tree_to_tree(old_tree, Some(new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot compute the commit diff ({e})"))?;
    if !limit_to_path {
        let mut find_options = DiffFindOptions::new();
        find_options.renames(true).copies(true).rename_limit(200);
        let _ = diff.find_similar(Some(&mut find_options));
    }
    for delta in diff.deltas() {
        let (new_path, old_path) = delta_paths(&delta);
        if new_path != repo_relative && old_path.as_deref() != Some(repo_relative) {
            continue;
        }
        return Ok(Some(CommitChange {
            status: delta_status(delta.status())
                .unwrap_or("modified")
                .to_string(),
            old_path: old_path.filter(|old| *old != new_path),
            old_oid: delta.old_file().id(),
            new_oid: delta.new_file().id(),
        }));
    }
    Ok(None)
}

fn commit_path_diff(
    repo: &Repository,
    old_tree: Option<&Tree<'_>>,
    new_tree: &Tree<'_>,
    workdir: &Path,
    repo_relative: &str,
) -> Result<Option<GitDiff>, String> {
    if repo_relative.is_empty() {
        return Ok(None);
    }
    let path = path_string(&abs_path(workdir, repo_relative));
    if let Some(change) = find_commit_change(repo, old_tree, new_tree, repo_relative)? {
        let original = read_commit_blob(repo, change.old_oid);
        let modified = read_commit_blob(repo, change.new_oid);
        return Ok(Some(build_diff(
            path,
            change.old_path,
            original,
            modified,
            &change.status,
        )));
    }

    // The path was not touched by this commit: compare the two tree versions if
    // they exist so the caller still gets a coherent (empty) diff.
    let old_tree_entry = old_tree.and_then(|tree| tree.get_path(Path::new(repo_relative)).ok());
    let new_tree_entry = new_tree.get_path(Path::new(repo_relative)).ok();
    if old_tree_entry.is_none() && new_tree_entry.is_none() {
        return Ok(None);
    }
    let original = old_tree_entry.and_then(|entry| read_commit_blob(repo, entry.id()));
    let modified = new_tree_entry.and_then(|entry| read_commit_blob(repo, entry.id()));
    Ok(Some(build_diff(path, None, original, modified, "modified")))
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    use crate::git::git_commit_detail_sync;

    #[test]
    fn commit_diff_handles_renames_and_commit_detail_paths_in_a_nested_workspace() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().unwrap().to_path_buf();
        write_file(&repo, "pkg/inside.txt", "one\n");
        write_file(
            &repo,
            "pkg/old.md",
            "a long enough line\nto detect the rename\n",
        );
        write_file(&repo, "other.txt", "outside\n");
        commit_all(&repo, "initial");
        write_file(&repo, "pkg/inside.txt", "two\n");
        fs::rename(workdir.join("pkg/old.md"), workdir.join("pkg/new.md")).unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("pkg/old.md")).unwrap();
        index.add_path(Path::new("pkg/new.md")).unwrap();
        index.add_path(Path::new("pkg/inside.txt")).unwrap();
        index.write().unwrap();
        let commit = stage_commit(&repo, "edit and rename").to_string();

        let nested = workdir.join("pkg").to_string_lossy().to_string();
        let detail = git_commit_detail_sync(nested.clone(), commit.clone()).expect("detail");
        let mut paths: Vec<&str> = detail.files.iter().map(|file| file.path.as_str()).collect();
        paths.sort();
        // Commit detail paths are repository-relative...
        assert_eq!(paths, vec!["pkg/inside.txt", "pkg/new.md"]);
        // ...and feeding them back from the nested workspace works.
        for rel in ["pkg/inside.txt", "inside.txt"] {
            let diff = git_commit_diff_sync(nested.clone(), commit.clone(), rel.into())
                .unwrap_or_else(|error| panic!("{rel}: {error}"));
            assert_eq!(
                (diff.original.as_str(), diff.modified.as_str()),
                ("one\n", "two\n")
            );
            assert_eq!(diff.status, "modified");
            assert!(diff.path.ends_with("pkg/inside.txt"), "{}", diff.path);
        }
        // The limited diff sees only an addition; the rename comes from the
        // whole-commit fallback.
        let renamed =
            git_commit_diff_sync(nested.clone(), commit.clone(), "new.md".into()).expect("rename");
        assert_eq!(renamed.status, "renamed");
        assert_eq!(renamed.old_path.as_deref(), Some("pkg/old.md"));
        assert_eq!(
            renamed.original,
            "a long enough line\nto detect the rename\n"
        );
        assert!(git_commit_diff_sync(nested, commit, "missing.txt".into()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn worktree_diff_stays_inside_the_workspace() {
        let temp = TempDir::new();
        let outside = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().unwrap().to_path_buf();
        fs::write(outside.path().join("secret.txt"), "secret\n").unwrap();
        write_file(&repo, "a.txt", "a\n");
        commit_all(&repo, "initial");

        let climb = format!(
            "../{}/secret.txt",
            outside.path().file_name().unwrap().to_string_lossy()
        );
        assert!(git_worktree_diff_sync(temp.display(), climb).is_err());

        // A symlink is diffed as its target path, never as the file behind it.
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), workdir.join("leak.txt"))
            .unwrap();
        let link = git_worktree_diff_sync(temp.display(), "leak.txt".into()).expect("link");
        assert!(!link.modified.contains("secret\n"));
        assert!(link.modified.ends_with("secret.txt"), "{}", link.modified);

        // Nor does a symlinked folder lead out of the workspace.
        std::os::unix::fs::symlink(outside.path(), workdir.join("linked")).unwrap();
        assert!(git_worktree_diff_sync(temp.display(), "linked/secret.txt".into()).is_err());

        // Opening a FIFO used to block the worker thread forever.
        let fifo = workdir.join("pipe");
        let made = std::process::Command::new("mkfifo").arg(&fifo).status();
        if made.map(|status| status.success()).unwrap_or(false) {
            assert!(git_worktree_diff_sync(temp.display(), "pipe".into()).is_err());
        }
    }

    #[test]
    fn worktree_diff_handles_modified_added_deleted_and_binary() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "src/app.ts", "const a = 1;\n");
        write_file(&repo, "src/gone.ts", "export {};\n");
        write_bytes(
            &repo,
            "assets/logo.png",
            &[0x89, 0x50, 0x4e, 0x47, 0x00, 0x01],
        );
        stage(&repo, "src/app.ts");
        stage(&repo, "src/gone.ts");
        stage(&repo, "assets/logo.png");
        stage_commit(&repo, "initial");

        write_file(&repo, "src/app.ts", "const a = 2;\n");
        fs::remove_file(repo.workdir().unwrap().join("src/gone.ts")).unwrap();
        write_file(&repo, "src/new.ts", "export const fresh = true;\n");
        write_bytes(
            &repo,
            "assets/logo.png",
            &[0x89, 0x50, 0x4e, 0x47, 0x00, 0x02],
        );

        let modified =
            git_worktree_diff_sync(temp.display(), "src/app.ts".into()).expect("modified diff");
        assert_eq!(modified.original, "const a = 1;\n");
        assert_eq!(modified.modified, "const a = 2;\n");
        assert!(!modified.binary);
        assert_eq!(modified.status, "modified");

        let added =
            git_worktree_diff_sync(temp.display(), "src/new.ts".into()).expect("added diff");
        assert_eq!(added.original, "");
        assert_eq!(added.modified, "export const fresh = true;\n");
        assert_eq!(added.status, "untracked");

        let deleted =
            git_worktree_diff_sync(temp.display(), "src/gone.ts".into()).expect("deleted diff");
        assert_eq!(deleted.original, "export {};\n");
        assert_eq!(deleted.modified, "");
        assert_eq!(deleted.status, "deleted");

        let binary =
            git_worktree_diff_sync(temp.display(), "assets/logo.png".into()).expect("binary");
        assert!(binary.binary);
        assert_eq!(binary.original, "");
        assert_eq!(binary.modified, "");

        assert!(git_worktree_diff_sync(temp.display(), "src/missing.ts".into()).is_err());
    }
}
