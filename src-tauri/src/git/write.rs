//! Working-tree writes: staging, unstaging, discarding and committing.

use git2::{build::CheckoutBuilder, ObjectType, Repository, Status};
use std::fs;
use std::path::{Path, PathBuf};

use super::repo::{
    abs_path, canonical_workdir, lossy, open_for_write, path_string, repo_path, short_oid,
    status_options,
};
use super::GitCommitResult;

/// Upper bound for one staged / discarded request. Keeps a runaway renderer
/// from handing the index thousands of paths in a single call.
const MAX_WRITE_PATHS: usize = 4096;
/// Commit messages are trimmed and capped; git itself has no hard limit.
const MAX_COMMIT_MESSAGE: usize = 10_000;

struct WriteTarget {
    /// Workspace-relative path (forward slashes, cleaned).
    rel: String,
    /// Workdir-relative path used by git2 index / checkout calls.
    repo_rel: String,
}

/// Normalise one renderer path. The IPC contract says paths are workspace
/// relative; anything absolute, climbing (..) or inside .git is rejected
/// before a single byte is written.
fn clean_relative_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("No file path was given".into());
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err("Paths must be relative to the workspace".into());
    }
    let bytes = normalized.as_bytes();
    if bytes.len() > 1 && bytes[1] == b':' {
        return Err("Paths must be relative to the workspace".into());
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("Paths must stay inside the workspace".into());
        }
        if part.eq_ignore_ascii_case(".git") {
            return Err("The .git folder cannot be modified".into());
        }
        parts.push(part);
    }
    if parts.is_empty() {
        return Err("No file path was given".into());
    }
    Ok(parts.join("/"))
}

/// Resolve one workspace-relative path and prove it really belongs to the
/// opened workspace. Files deleted from the worktree have no inode left, so the
/// nearest existing ancestor is canonicalised instead; that still rejects
/// climbing out of the workspace and symlinks that point outside the repository.
fn resolve_write_target(workspace: &Path, prefix: &str, raw: &str) -> Result<WriteTarget, String> {
    let rel = clean_relative_path(raw)?;
    let abs = abs_path(workspace, &rel);
    let workspace_root = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let mut probe = abs.clone();
    let mut existing: Option<PathBuf> = None;
    loop {
        if fs::symlink_metadata(&probe).is_ok() {
            existing = Some(probe);
            break;
        }
        match probe.parent() {
            Some(parent) if parent.starts_with(&workspace_root) || parent == workspace_root => {
                probe = parent.to_path_buf();
            }
            _ => break,
        }
    }
    let existing = existing.ok_or_else(|| "This path is outside the workspace".to_string())?;
    let canonical =
        fs::canonicalize(&existing).map_err(|_| "This path cannot be resolved".to_string())?;
    if !canonical.starts_with(&workspace_root) {
        return Err("This path is outside the workspace".into());
    }
    crate::scope::require(&canonical)?;
    let repo_rel = repo_path(prefix, &rel);
    if repo_rel.is_empty() {
        return Err("No file path was given".into());
    }
    if repo_rel
        .split('/')
        .any(|part| part.eq_ignore_ascii_case(".git"))
    {
        return Err("The .git folder cannot be modified".into());
    }
    Ok(WriteTarget { rel, repo_rel })
}

fn resolve_write_targets(
    workspace: &Path,
    prefix: &str,
    paths: &[String],
) -> Result<Vec<WriteTarget>, String> {
    if paths.len() > MAX_WRITE_PATHS {
        return Err("Too many paths in one request".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut targets = Vec::new();
    for raw in paths {
        let target = resolve_write_target(workspace, prefix, raw)?;
        if seen.insert(target.repo_rel.clone()) {
            targets.push(target);
        }
    }
    if targets.is_empty() {
        return Err("No file paths were given".into());
    }
    Ok(targets)
}

fn repo_status_entries(repo: &Repository) -> Result<Vec<(String, Status)>, String> {
    let statuses = repo
        .statuses(Some(&mut status_options()))
        .map_err(|e| format!("Cannot read the git status ({e})"))?;
    Ok(statuses
        .iter()
        .filter_map(|entry| {
            let path = path_string(Path::new(&lossy(entry.path_bytes())));
            if path.is_empty() || path == ".git" || path.starts_with(".git/") {
                return None;
            }
            Some((path, entry.status()))
        })
        .collect())
}

fn workdir_has_file(workdir: &Path, repo_rel: &str) -> bool {
    fs::symlink_metadata(workdir.join(repo_rel))
        .map(|meta| !meta.is_dir())
        .unwrap_or(false)
}

fn is_under(prefix: &str, path: &str) -> bool {
    path == prefix || path.starts_with(&format!("{prefix}/"))
}
#[tauri::command]
pub async fn git_stage(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
    crate::blocking::run(move || git_stage_sync(workspace_path, paths)).await
}

pub(crate) fn git_stage_sync(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_for_write(&workspace_path)?;
    let targets = resolve_write_targets(&workspace, &prefix, &paths)?;
    let workdir = canonical_workdir(&repo)?;
    let statuses = repo_status_entries(&repo)?;
    let mut to_add: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut to_remove: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();

    for target in &targets {
        let related: Vec<&(String, Status)> = statuses
            .iter()
            .filter(|(path, _)| is_under(&target.repo_rel, path))
            .collect();
        let is_dir = abs_path(&workspace, &target.rel).is_dir();
        if is_dir || related.len() > 1 {
            // A directory (or a prefix that expands to several entries) stages
            // every descendant: additions for files that still exist, removals
            // for tracked files deleted from the worktree.
            for (path, _) in related {
                if workdir_has_file(&workdir, path) {
                    to_add.insert(path.clone());
                } else {
                    to_remove.insert(path.clone());
                }
            }
            continue;
        }
        if !related.is_empty() {
            if workdir_has_file(&workdir, &target.repo_rel) {
                to_add.insert(target.repo_rel.clone());
            } else {
                to_remove.insert(target.repo_rel.clone());
            }
        } else if workdir_has_file(&workdir, &target.repo_rel) {
            to_add.insert(target.repo_rel.clone());
        } else {
            return Err(format!("{} does not exist in the working tree", target.rel));
        }
    }

    let mut index = repo
        .index()
        .map_err(|e| format!("Cannot open the git index ({e})"))?;
    let mut touched = 0usize;
    for path in &to_add {
        if index.add_path(Path::new(path)).is_ok() {
            touched += 1;
        }
    }
    for path in &to_remove {
        if index.remove_path(Path::new(path)).is_ok() {
            touched += 1;
        }
    }
    if touched > 0 {
        index
            .write()
            .map_err(|e| format!("Cannot update the git index ({e})"))?;
    }
    Ok(touched)
}

#[tauri::command]
pub async fn git_unstage(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
    crate::blocking::run(move || git_unstage_sync(workspace_path, paths)).await
}

pub(crate) fn git_unstage_sync(
    workspace_path: String,
    paths: Vec<String>,
) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_for_write(&workspace_path)?;
    let targets = resolve_write_targets(&workspace, &prefix, &paths)?;
    let index = repo
        .index()
        .map_err(|e| format!("Cannot open the git index ({e})"))?;
    let mut matched: Vec<String> = Vec::new();
    for entry in index.iter() {
        let repo_rel = path_string(Path::new(&lossy(&entry.path)));
        if targets
            .iter()
            .any(|target| is_under(&target.repo_rel, &repo_rel))
        {
            matched.push(repo_rel);
        }
    }
    matched.sort();
    matched.dedup();
    if matched.is_empty() {
        return Ok(0);
    }

    let head = repo
        .head()
        .ok()
        .and_then(|reference| reference.peel(ObjectType::Commit).ok());
    if let Some(head) = head {
        // Re-point the index entries at HEAD, keeping the worktree untouched.
        repo.reset_default(Some(&head), matched.iter().map(|path| path.as_str()))
            .map_err(|e| format!("Cannot unstage these paths ({e})"))?;
    } else {
        // Unborn HEAD (fresh repository): there is no tree to reset to, so the
        // entries simply leave the index and the files become untracked again.
        let mut index = repo
            .index()
            .map_err(|e| format!("Cannot open the git index ({e})"))?;
        for path in &matched {
            let _ = index.remove_path(Path::new(path));
        }
        index
            .write()
            .map_err(|e| format!("Cannot update the git index ({e})"))?;
    }
    Ok(matched.len())
}

#[tauri::command]
pub async fn git_discard(
    workspace_path: String,
    paths: Vec<String>,
    include_untracked: bool,
) -> Result<usize, String> {
    crate::blocking::run(move || git_discard_sync(workspace_path, paths, include_untracked)).await
}

pub(crate) fn git_discard_sync(
    workspace_path: String,
    paths: Vec<String>,
    include_untracked: bool,
) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_for_write(&workspace_path)?;
    let targets = resolve_write_targets(&workspace, &prefix, &paths)?;
    let workdir = canonical_workdir(&repo)?;
    let statuses = repo_status_entries(&repo)?;

    let mut checkout_paths: Vec<String> = Vec::new();
    let mut delete_paths: Vec<String> = Vec::new();
    for target in &targets {
        for (repo_rel, status) in &statuses {
            if !is_under(&target.repo_rel, repo_rel) || status.is_conflicted() {
                continue;
            }
            if status.is_wt_new() && !status.is_index_new() {
                // Untracked: only ever removed on an explicit confirmation.
                if include_untracked {
                    delete_paths.push(repo_rel.clone());
                }
            } else if status.is_wt_modified()
                || status.is_wt_deleted()
                || status.is_wt_typechange()
                || status.is_wt_renamed()
            {
                checkout_paths.push(repo_rel.clone());
            }
        }
    }
    checkout_paths.sort();
    checkout_paths.dedup();
    delete_paths.sort();
    delete_paths.dedup();

    let mut changed = 0usize;
    if !checkout_paths.is_empty() {
        let mut options = CheckoutBuilder::new();
        options.force().remove_untracked(false).update_index(false);
        for path in &checkout_paths {
            options.path(path.as_str());
        }
        repo.checkout_index(None, Some(&mut options))
            .map_err(|e| format!("Cannot discard these changes ({e})"))?;
        changed += checkout_paths.len();
    }

    for repo_rel in &delete_paths {
        if repo_rel
            .split('/')
            .any(|part| part.eq_ignore_ascii_case(".git"))
        {
            continue;
        }
        let absolute = workdir.join(repo_rel);
        match fs::symlink_metadata(&absolute) {
            // Never remove a directory: an untracked folder is deleted file by
            // file, leaving the folder itself in place.
            Ok(meta) if !meta.is_dir() => {
                fs::remove_file(&absolute)
                    .map_err(|e| format!("Cannot delete {repo_rel} ({e})"))?;
                changed += 1;
            }
            _ => {}
        }
    }

    Ok(changed)
}

#[tauri::command]
pub async fn git_commit(
    workspace_path: String,
    message: String,
) -> Result<GitCommitResult, String> {
    crate::blocking::run(move || git_commit_sync(workspace_path, message)).await
}

pub(crate) fn git_commit_sync(
    workspace_path: String,
    message: String,
) -> Result<GitCommitResult, String> {
    let (repo, _workspace, _prefix) = open_for_write(&workspace_path)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("A commit message is required".into());
    }
    if message.len() > MAX_COMMIT_MESSAGE {
        return Err("The commit message is too long".into());
    }

    let mut index = repo
        .index()
        .map_err(|e| format!("Cannot open the git index ({e})"))?;
    index
        .write()
        .map_err(|e| format!("Cannot update the git index ({e})"))?;
    let tree_id = index
        .write_tree()
        .map_err(|e| format!("Cannot write the staged tree ({e})"))?;
    let tree = repo
        .find_tree(tree_id)
        .map_err(|e| format!("Cannot read the staged tree ({e})"))?;

    let parent = repo
        .head()
        .ok()
        .and_then(|reference| reference.target())
        .and_then(|oid| repo.find_commit(oid).ok());
    match &parent {
        Some(parent) => {
            if parent.tree_id() == tree_id {
                return Err("There are no staged changes to commit".into());
            }
        }
        None => {
            if index.is_empty() {
                return Err("There are no staged changes to commit".into());
            }
        }
    }

    // Prefer the repository/global user identity; never invent an author.
    let author = repo
        .signature()
        .map_err(|_| "Set git user.name and user.email before committing".to_string())?;
    let committer = repo.signature().unwrap_or_else(|_| author.clone());
    let parents: Vec<&git2::Commit> = parent.iter().collect();
    let oid = repo
        .commit(Some("HEAD"), &author, &committer, message, &tree, &parents)
        .map_err(|e| format!("Cannot create the commit ({e})"))?;

    // Refresh the stat cache so the next git_status pass sees the new HEAD.
    if let Ok(mut index) = repo.index() {
        let _ = index.read(false);
    }

    Ok(GitCommitResult {
        id: oid.to_string(),
        short_id: short_oid(oid),
        summary: message.lines().next().unwrap_or(message).to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;
    // The command wrappers above only forward to the blocking pool; the tests
    // exercise the synchronous implementations directly.
    use super::{
        git_commit_sync as git_commit, git_discard_sync as git_discard,
        git_stage_sync as git_stage, git_unstage_sync as git_unstage,
    };

    use crate::git::{git_log_sync, git_status_sync};

    #[test]
    fn stage_folder_commit_and_unstage_round_trip() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "src/app.ts", "one\n");
        stage(&repo, "src/app.ts");
        stage_commit(&repo, "initial");

        write_file(&repo, "src/app.ts", "two\n");
        write_file(&repo, "src/new.ts", "new\n");
        let staged = git_stage(
            temp.display(),
            vec!["src/app.ts".into(), "src/new.ts".into()],
        )
        .expect("stage files");
        assert_eq!(staged, 2);

        let entries = git_status_sync(temp.display(), Vec::new()).expect("status");
        let staged_entry = |rel: &str| {
            entries
                .iter()
                .find(|entry| entry.rel_path == rel && entry.staged)
        };
        assert_eq!(
            staged_entry("src/app.ts").map(|entry| entry.status.as_str()),
            Some("modified")
        );
        assert_eq!(
            staged_entry("src/new.ts").map(|entry| entry.status.as_str()),
            Some("added")
        );

        // The backend also accepts a folder prefix instead of individual files.
        write_file(&repo, "src/deep/nested.txt", "nested\n");
        write_file(&repo, "src/deep/more/nested.md", "docs\n");
        let staged_folder =
            git_stage(temp.display(), vec!["src/deep".into()]).expect("stage folder");
        assert_eq!(staged_folder, 2);
        let entries = git_status_sync(temp.display(), Vec::new()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "src/deep/nested.txt" && entry.staged));
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "src/deep/more/nested.md" && entry.staged));

        let result = git_commit(temp.display(), "feat: working tree".into()).expect("commit");
        assert_eq!(result.summary, "feat: working tree");
        assert_eq!(result.id.len(), 40);
        assert_eq!(result.short_id, result.id[..7]);
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log[0].id, result.id);
        assert_eq!(log[0].summary, "feat: working tree");
        assert!(git_status_sync(temp.display(), Vec::new())
            .expect("status")
            .is_empty());

        // Stage a fresh edit and unstage it again: the file stays tracked and
        // modified in the worktree, but leaves the index.
        write_file(&repo, "src/app.ts", "three\n");
        git_stage(temp.display(), vec!["src/app.ts".into()]).expect("stage edit");
        let unstaged = git_unstage(temp.display(), vec!["src/app.ts".into()]).expect("unstage");
        assert_eq!(unstaged, 1);
        let entries = git_status_sync(temp.display(), Vec::new()).expect("status");
        assert!(entries.iter().any(|entry| entry.rel_path == "src/app.ts"
            && !entry.staged
            && entry.status == "modified"));
        assert!(!entries
            .iter()
            .any(|entry| entry.rel_path == "src/app.ts" && entry.staged));
    }

    #[test]
    fn stage_and_unstage_support_the_initial_unborn_repository() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "draft.md", "draft\n");

        assert_eq!(
            git_stage(temp.display(), vec!["draft.md".into()]).expect("stage"),
            1
        );
        let entries = git_status_sync(temp.display(), Vec::new()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "draft.md" && entry.staged && entry.status == "added"));

        // No HEAD exists yet, so unstage falls back to removing the index entry.
        assert_eq!(
            git_unstage(temp.display(), vec!["draft.md".into()]).expect("unstage"),
            1
        );
        let entries = git_status_sync(temp.display(), Vec::new()).expect("status");
        assert!(entries.iter().any(|entry| entry.rel_path == "draft.md"
            && !entry.staged
            && entry.status == "untracked"));
        assert!(git_log_sync(temp.display(), None, None)
            .expect("log")
            .is_empty());
    }

    #[test]
    fn discard_restores_tracked_files_and_only_deletes_confirmed_untracked() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "tracked.txt", "original\n");
        write_file(&repo, "deleted.txt", "keep me\n");
        stage(&repo, "tracked.txt");
        stage(&repo, "deleted.txt");
        stage_commit(&repo, "initial");

        write_file(&repo, "tracked.txt", "changed\n");
        fs::remove_file(workdir.join("deleted.txt")).expect("delete tracked file");
        write_file(&repo, "untracked.txt", "scratch\n");
        write_file(&repo, "nested/untracked.txt", "scratch\n");

        // A tracked discard never touches untracked files.
        let restored = git_discard(
            temp.display(),
            vec!["tracked.txt".into(), "deleted.txt".into()],
            false,
        )
        .expect("discard tracked");
        assert_eq!(restored, 2);
        assert_eq!(
            fs::read_to_string(workdir.join("tracked.txt")).unwrap(),
            "original\n"
        );
        assert_eq!(
            fs::read_to_string(workdir.join("deleted.txt")).unwrap(),
            "keep me\n"
        );
        assert!(workdir.join("untracked.txt").exists());
        let remaining = git_status_sync(temp.display(), Vec::new()).expect("status");
        assert!(remaining.iter().all(|entry| entry.status == "untracked"));
        assert!(remaining.iter().all(|entry| !entry.staged));

        // Untracked files only disappear when the caller confirms it, and the
        // containing folders are never removed.
        let ignored =
            git_discard(temp.display(), vec!["nested".into()], false).expect("skip untracked");
        assert_eq!(ignored, 0);
        assert!(workdir.join("nested/untracked.txt").exists());

        let deleted =
            git_discard(temp.display(), vec!["nested".into()], true).expect("delete untracked");
        assert_eq!(deleted, 1);
        assert!(!workdir.join("nested/untracked.txt").exists());
        assert!(workdir.join("nested").is_dir());
        assert!(workdir.join("untracked.txt").exists());
    }

    #[test]
    fn commit_requires_a_message_and_staged_changes() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");

        assert!(git_commit(temp.display(), "   ".into()).is_err());
        assert!(git_commit(temp.display(), "nothing staged".into()).is_err());

        write_file(&repo, "a.txt", "b\n");
        git_stage(temp.display(), vec!["a.txt".into()]).expect("stage");
        let result = git_commit(temp.display(), "update a.txt".into()).expect("commit");
        assert_eq!(result.summary, "update a.txt");
        assert!(git_status_sync(temp.display(), Vec::new())
            .expect("status")
            .is_empty());
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log[0].id, result.id);
    }

    #[test]
    fn write_commands_reject_paths_outside_the_workspace() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");

        let outside = temp
            .path()
            .parent()
            .expect("parent")
            .join(format!("lume-outside-{}.txt", std::process::id()));
        fs::write(&outside, "secret\n").expect("outside file");
        let outside_name = outside
            .file_name()
            .expect("name")
            .to_string_lossy()
            .to_string();

        assert!(git_stage(temp.display(), vec!["../".to_string() + &outside_name]).is_err());
        assert!(git_stage(temp.display(), vec![outside.to_string_lossy().to_string()]).is_err());
        assert!(git_unstage(temp.display(), vec!["../escape.txt".into()]).is_err());
        assert!(git_discard(temp.display(), vec!["../escape.txt".into()], true).is_err());
        assert!(git_stage(temp.display(), vec![".git/config".into()]).is_err());
        assert!(outside.exists());
        let _ = fs::remove_file(outside);
    }
}
