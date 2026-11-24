//! Diffs for the working tree and for individual commits.

use git2::{DiffFindOptions, DiffOptions, Oid, Repository, Status};
use std::fs;
use std::io::Read;
use std::path::Path;

use super::repo::{
    abs_path, canonical_workdir, delta_paths, delta_status, is_binary_bytes, open_repo,
    path_string, read_commit_blob, repo_path, resolve_commit, text_side, workspace_prefix,
    MAX_DIFF_BYTES,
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
    let repo_relative = repo_path(&prefix, &rel_path);
    if repo_relative.is_empty() {
        return Err("No file path was given".into());
    }
    let absolute = abs_path(&workspace, &rel_path);

    let old_bytes = head_blob_bytes(&repo, &repo_relative);
    let new_bytes = read_worktree(&absolute);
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

fn read_worktree(path: &Path) -> Option<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.is_dir() {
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
    if !has_old {
        return "untracked".into();
    }
    let status = repo
        .status_file(Path::new(repo_relative))
        .unwrap_or_else(|_| Status::empty());
    if status.is_conflicted() {
        return "conflicted".into();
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
    let repo_relative = repo_path(&prefix, &rel_path);

    let new_tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let old_tree = commit.parent(0).ok().and_then(|parent| parent.tree().ok());
    let mut options = DiffOptions::new();
    options
        .include_typechange(true)
        .include_unmodified(false)
        .ignore_submodules(false);
    let mut diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot compute the commit diff ({e})"))?;
    let mut find_options = DiffFindOptions::new();
    find_options.renames(true).copies(true).rename_limit(200);
    let _ = diff.find_similar(Some(&mut find_options));

    let mut matched: Option<(String, Option<String>, String, Oid, Oid)> = None;
    let count = diff.deltas().len();
    for index in 0..count {
        let delta = match diff.get_delta(index) {
            Some(delta) => delta,
            None => continue,
        };
        let (new_path, old_path) = delta_paths(&delta);
        if new_path != repo_relative && old_path.as_deref() != Some(repo_relative.as_str()) {
            continue;
        }
        let status = delta_status(delta.status())
            .unwrap_or("modified")
            .to_string();
        matched = Some((
            new_path,
            old_path,
            status,
            delta.old_file().id(),
            delta.new_file().id(),
        ));
        break;
    }

    let absolute = abs_path(&workspace, &rel_path);
    let path = path_string(&absolute);

    if let Some((new_path, old_path, status, old_oid, new_oid)) = matched {
        let original = read_commit_blob(&repo, old_oid);
        let modified = read_commit_blob(&repo, new_oid);
        let rename_from = old_path.and_then(|old| if old != new_path { Some(old) } else { None });
        return Ok(build_diff(path, rename_from, original, modified, &status));
    }

    // The path was not touched by this commit: compare the two tree versions if
    // they exist so the caller still gets a coherent (empty) diff.
    let old_tree_entry = old_tree
        .as_ref()
        .and_then(|tree| tree.get_path(Path::new(&repo_relative)).ok());
    let new_tree_entry = new_tree.get_path(Path::new(&repo_relative)).ok();
    if old_tree_entry.is_none() && new_tree_entry.is_none() {
        return Err("This file is not part of the commit".into());
    }
    let original = old_tree_entry.and_then(|entry| read_commit_blob(&repo, entry.id()));
    let modified = new_tree_entry.and_then(|entry| read_commit_blob(&repo, entry.id()));
    Ok(build_diff(path, None, original, modified, "modified"))
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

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
