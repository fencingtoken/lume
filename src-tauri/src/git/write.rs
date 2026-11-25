//! Working-tree writes: staging, unstaging, discarding and committing.

use git2::{
    build::CheckoutBuilder, Delta, DiffFindOptions, Index, IndexEntry, IndexTime, ObjectType,
    Repository, RepositoryState, Status,
};
use std::fs;
use std::path::{Path, PathBuf};

use super::repo::{
    abs_path, canonical_workdir, clean_relative_path, lossy, open_for_write, path_string,
    repo_path, short_oid, status_entry_path, status_options,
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

/// Resolve one workspace-relative path and prove it really belongs to the
/// opened workspace. Files deleted from the worktree have no inode left, so the
/// nearest existing ancestor is canonicalised instead; that still rejects
/// climbing out of the workspace and symlinks that point outside the repository.
fn resolve_write_target(
    workspace: &Path,
    workspace_root: &Path,
    prefix: &str,
    raw: &str,
) -> Result<WriteTarget, String> {
    let rel = clean_relative_path(raw)?;
    let abs = abs_path(workspace, &rel);
    let mut probe = abs.clone();
    let mut existing: Option<PathBuf> = None;
    loop {
        if fs::symlink_metadata(&probe).is_ok() {
            existing = Some(probe);
            break;
        }
        match probe.parent() {
            Some(parent) if parent.starts_with(workspace_root) => {
                probe = parent.to_path_buf();
            }
            _ => break,
        }
    }
    let existing = existing.ok_or_else(|| "This path is outside the workspace".to_string())?;
    let canonical =
        fs::canonicalize(&existing).map_err(|_| "This path cannot be resolved".to_string())?;
    if !canonical.starts_with(workspace_root) {
        return Err("This path is outside the workspace".into());
    }
    crate::files::scope::require(&canonical)?;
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
    // Canonicalised once per request rather than once per path.
    let workspace_root = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let mut seen = std::collections::BTreeSet::new();
    let mut targets = Vec::new();
    for raw in paths {
        let target = resolve_write_target(workspace, &workspace_root, prefix, raw)?;
        if seen.insert(target.repo_rel.clone()) {
            targets.push(target);
        }
    }
    if targets.is_empty() {
        return Err("No file paths were given".into());
    }
    Ok(targets)
}

/// Status entries keyed by their current path and sorted, so each target can
/// find its entries with `sorted_under`.
fn repo_status_entries(repo: &Repository) -> Result<Vec<(String, Status)>, String> {
    let statuses = repo
        .statuses(Some(&mut status_options()))
        .map_err(|e| format!("Cannot read the git status ({e})"))?;
    let mut entries: Vec<(String, Status)> = statuses
        .iter()
        .filter_map(|entry| {
            let path = status_entry_path(&entry);
            if path.is_empty() || path == ".git" || path.starts_with(".git/") {
                return None;
            }
            Some((path, entry.status()))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(entries)
}

/// Items of a path-sorted list that are `target` itself or inside it as a
/// folder. Binary search keeps "stage all" on thousands of paths from
/// rescanning the whole status list once per path.
fn sorted_under<'a, T>(
    items: &'a [(String, T)],
    target: &'a str,
) -> impl Iterator<Item = &'a (String, T)> + 'a {
    let exact_start = items.partition_point(|(path, _)| path.as_str() < target);
    let exact = items[exact_start..]
        .iter()
        .take_while(move |(path, _)| path.as_str() == target);
    let folder = format!("{target}/");
    let folder_start = items.partition_point(|(path, _)| path.as_str() < folder.as_str());
    let children = items[folder_start..]
        .iter()
        .take_while(move |(path, _)| path.starts_with(folder.as_str()));
    exact.chain(children)
}

fn workdir_has_file(workdir: &Path, repo_rel: &str) -> bool {
    fs::symlink_metadata(workdir.join(repo_rel))
        .map(|meta| !meta.is_dir())
        .unwrap_or(false)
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
        let related: Vec<&(String, Status)> = sorted_under(&statuses, &target.repo_rel).collect();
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
    let mut first_error: Option<String> = None;
    for (path, added) in to_add
        .iter()
        .map(|path| (path, true))
        .chain(to_remove.iter().map(|path| (path, false)))
    {
        let result = if added {
            index.add_path(Path::new(path))
        } else {
            index.remove_path(Path::new(path))
        };
        match result {
            Ok(()) => touched += 1,
            Err(error) => {
                first_error.get_or_insert_with(|| format!("Cannot stage {path} ({error})"));
            }
        }
    }
    if touched > 0 {
        index
            .write()
            .map_err(|e| format!("Cannot update the git index ({e})"))?;
    } else if let Some(error) = first_error {
        // Nothing changed, so report why instead of a silent no-op. Partial
        // failures keep succeeding so the caller still refreshes the list.
        return Err(error);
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
    let mut index = repo
        .index()
        .map_err(|e| format!("Cannot open the git index ({e})"))?;
    // Unborn HEAD (fresh repository): every index entry shows up as added, so
    // unstaging simply makes those files untracked again.
    let head_tree = repo.head().ok().and_then(|head| head.peel_to_tree().ok());

    // The staged changes are exactly the HEAD-to-index diff. Walking it (not
    // the index) also finds staged deletions, whose path has left the index,
    // and pairing renames lets the renamed row restore its old path as well.
    let mut diff = repo
        .diff_tree_to_index(head_tree.as_ref(), Some(&index), None)
        .map_err(|e| format!("Cannot read the staged changes ({e})"))?;
    let mut find = DiffFindOptions::new();
    find.renames(true);
    let _ = diff.find_similar(Some(&mut find));

    let mut sides: Vec<(String, usize)> = Vec::new();
    for (position, delta) in diff.deltas().enumerate() {
        for file in [delta.old_file(), delta.new_file()] {
            if let Some(path) = file.path_bytes() {
                sides.push((path_string(Path::new(&lossy(path))), position));
            }
        }
    }
    sides.sort();
    sides.dedup();
    let mut selected = std::collections::BTreeSet::new();
    for target in &targets {
        selected.extend(sorted_under(&sides, &target.repo_rel).map(|(_, position)| *position));
    }
    if selected.is_empty() {
        return Ok(0);
    }

    for position in &selected {
        if let Some(delta) = diff.get_delta(*position) {
            reset_to_head(&mut index, head_tree.as_ref(), &delta)
                .map_err(|e| format!("Cannot unstage these paths ({e})"))?;
        }
    }
    index
        .write()
        .map_err(|e| format!("Cannot update the git index ({e})"))?;
    Ok(selected.len())
}

/// Point one staged change back at HEAD, as `git reset -- <path>` does, and
/// leave the worktree alone. Paths come straight from the diff, so file names
/// with pathspec characters ("[", "*", a leading "!") match only themselves.
fn reset_to_head(
    index: &mut Index,
    head_tree: Option<&git2::Tree<'_>>,
    delta: &git2::DiffDelta<'_>,
) -> Result<(), git2::Error> {
    if let Some(path) = delta.new_file().path() {
        // Conflict stages may not exist; that is not an error here.
        let _ = index.conflict_remove(path);
        if delta.status() != Delta::Deleted {
            index.remove_path(path)?;
        }
    }
    let old_file = delta.old_file();
    let (Some(tree), Some(path), Some(path_bytes)) =
        (head_tree, old_file.path(), old_file.path_bytes())
    else {
        return Ok(());
    };
    let Ok(entry) = tree.get_path(path) else {
        return Ok(());
    };
    if entry.kind() == Some(ObjectType::Tree) {
        return Ok(());
    }
    // Zeroed stat data, like git_reset_default: the next status re-hashes
    // the worktree file instead of trusting a stale timestamp.
    index.add(&IndexEntry {
        ctime: IndexTime::new(0, 0),
        mtime: IndexTime::new(0, 0),
        dev: 0,
        ino: 0,
        mode: entry.filemode() as u32,
        uid: 0,
        gid: 0,
        file_size: 0,
        id: entry.id(),
        flags: 0,
        flags_extended: 0,
        path: path_bytes.to_vec(),
    })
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
        for (repo_rel, status) in sorted_under(&statuses, &target.repo_rel) {
            if status.is_conflicted() {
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
        // Literal paths: as pathspecs, "a[1].txt" also matched "a1.txt" and a
        // file named "*.txt" reverted every modified .txt file.
        options
            .force()
            .remove_untracked(false)
            .update_index(false)
            .disable_pathspec_match(true);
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

/// Files `git commit` removes once the commit that concludes a merge,
/// cherry-pick or revert exists. Rebase and bisect state is left untouched,
/// which is why git2's cleanup_state (it removes those too) is not used.
fn concluded_state_files(state: RepositoryState) -> &'static [&'static str] {
    match state {
        RepositoryState::Merge => &["MERGE_HEAD", "MERGE_MODE", "MERGE_MSG", "AUTO_MERGE"],
        RepositoryState::CherryPick | RepositoryState::CherryPickSequence => {
            &["CHERRY_PICK_HEAD", "MERGE_MSG"]
        }
        RepositoryState::Revert | RepositoryState::RevertSequence => &["REVERT_HEAD", "MERGE_MSG"],
        _ => &[],
    }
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
    let (mut repo, _workspace, _prefix) = open_for_write(&workspace_path)?;
    let message = message.trim();
    if message.is_empty() {
        return Err("A commit message is required".into());
    }
    if message.len() > MAX_COMMIT_MESSAGE {
        return Err("The commit message is too long".into());
    }

    // The commit that concludes a merge must also record the merged heads;
    // committing on HEAD alone silently dropped them and left the merge open.
    let state = repo.state();
    let mut merge_heads: Vec<git2::Oid> = Vec::new();
    if state == RepositoryState::Merge {
        repo.mergehead_foreach(|oid| {
            merge_heads.push(*oid);
            true
        })
        .map_err(|e| format!("Cannot read the merge heads ({e})"))?;
    }

    let mut index = repo
        .index()
        .map_err(|e| format!("Cannot open the git index ({e})"))?;
    if index.has_conflicts() {
        return Err("Resolve the merge conflicts before committing".into());
    }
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
            // A merge may legitimately keep HEAD's tree (for example "ours").
            if merge_heads.is_empty() && parent.tree_id() == tree_id {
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
    let mut parent_commits: Vec<git2::Commit> = parent.into_iter().collect();
    for oid in &merge_heads {
        let merged = repo
            .find_commit(*oid)
            .map_err(|e| format!("Cannot read the merged commit ({e})"))?;
        parent_commits.push(merged);
    }
    let parents: Vec<&git2::Commit> = parent_commits.iter().collect();
    let oid = repo
        .commit(Some("HEAD"), &author, &committer, message, &tree, &parents)
        .map_err(|e| format!("Cannot create the commit ({e})"))?;
    for name in concluded_state_files(state) {
        // Missing files are fine; the operation is over either way.
        let _ = fs::remove_file(repo.path().join(name));
    }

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

    fn staged_status(temp: &TempDir, rel: &str) -> Option<String> {
        git_status_sync(temp.display(), Vec::new())
            .expect("status")
            .into_iter()
            .find(|entry| entry.rel_path == rel && entry.staged)
            .map(|entry| entry.status)
    }

    #[test]
    fn unstage_restores_staged_deletions_and_both_sides_of_a_rename() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "gone.txt", "bye\n");
        write_file(&repo, "a.txt", "same content line\nmore lines here\n");
        commit_all(&repo, "initial");

        // git rm gone.txt, then git mv a.txt b.txt.
        let mut index = repo.index().expect("index");
        index.remove_path(Path::new("gone.txt")).expect("rm");
        fs::remove_file(workdir.join("gone.txt")).expect("delete");
        fs::rename(workdir.join("a.txt"), workdir.join("b.txt")).expect("mv");
        index.remove_path(Path::new("a.txt")).expect("rm old");
        index.add_path(Path::new("b.txt")).expect("add new");
        index.write().expect("write index");

        // The rename is listed under the path that exists now.
        assert_eq!(staged_status(&temp, "b.txt").as_deref(), Some("renamed"));
        assert_eq!(staged_status(&temp, "a.txt"), None);
        assert_eq!(staged_status(&temp, "gone.txt").as_deref(), Some("deleted"));

        // A staged deletion has no index entry left, which used to make this a
        // silent no-op.
        assert_eq!(
            git_unstage(temp.display(), vec!["gone.txt".into()]).expect("unstage"),
            1
        );
        assert_eq!(staged_status(&temp, "gone.txt"), None);
        let mut fresh = repo.index().expect("index");
        fresh.read(true).expect("reload index");
        assert!(fresh.get_path(Path::new("gone.txt"), 0).is_some());

        // Unstaging the renamed row restores the old path in the index too.
        assert_eq!(
            git_unstage(temp.display(), vec!["b.txt".into()]).expect("unstage"),
            1
        );
        let entries = git_status_sync(temp.display(), Vec::new()).expect("status");
        assert!(
            entries.iter().all(|entry| !entry.staged),
            "nothing stays staged"
        );
        let unstaged = |rel: &str| {
            entries
                .iter()
                .find(|entry| entry.rel_path == rel)
                .map(|entry| entry.status.as_str())
        };
        assert_eq!(unstaged("a.txt"), Some("deleted"));
        assert_eq!(unstaged("b.txt"), Some("untracked"));
        assert_eq!(unstaged("gone.txt"), Some("deleted"));
    }

    #[test]
    fn discard_and_unstage_treat_file_names_literally() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        for name in ["a1.txt", "a[1].txt", "*.txt", "x.txt", "!x.txt"] {
            write_file(&repo, name, "original\n");
        }
        commit_all(&repo, "initial");
        for name in ["a1.txt", "a[1].txt", "*.txt", "x.txt", "!x.txt"] {
            write_file(&repo, name, "edited\n");
        }
        let read = |name: &str| fs::read_to_string(workdir.join(name)).unwrap();

        // As pathspecs these also matched a1.txt, every .txt file, or
        // everything but x.txt.
        for name in ["a[1].txt", "*.txt", "!x.txt"] {
            git_discard(temp.display(), vec![name.into()], false).expect("discard");
            assert_eq!(read(name), "original\n", "{name} is restored");
        }
        assert_eq!(read("a1.txt"), "edited\n");
        assert_eq!(read("x.txt"), "edited\n");

        git_stage(temp.display(), vec!["a1.txt".into(), "x.txt".into()]).expect("stage");
        write_file(&repo, "a[1].txt", "edited again\n");
        git_stage(temp.display(), vec!["a[1].txt".into()]).expect("stage bracket");
        git_unstage(temp.display(), vec!["a[1].txt".into()]).expect("unstage bracket");
        assert_eq!(staged_status(&temp, "a[1].txt"), None);
        assert_eq!(staged_status(&temp, "a1.txt").as_deref(), Some("modified"));
        assert_eq!(staged_status(&temp, "x.txt").as_deref(), Some("modified"));
    }

    #[test]
    fn commit_concludes_a_conflicted_merge_with_both_parents() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "f.txt", "base\n");
        let base = commit_all(&repo, "base");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("other", &base_commit, false).expect("branch");
        }
        write_file(&repo, "f.txt", "main\n");
        let main_tip = commit_all(&repo, "main side");

        // Commit on "other" without moving HEAD, then merge it into main.
        let other_tip = {
            let mut index = git2::Index::new().expect("index");
            let blob = repo.blob(b"other\n").expect("blob");
            index
                .add(&IndexEntry {
                    ctime: IndexTime::new(0, 0),
                    mtime: IndexTime::new(0, 0),
                    dev: 0,
                    ino: 0,
                    mode: 0o100644,
                    uid: 0,
                    gid: 0,
                    file_size: 0,
                    id: blob,
                    flags: 0,
                    flags_extended: 0,
                    path: b"f.txt".to_vec(),
                })
                .expect("entry");
            let tree = repo
                .find_tree(index.write_tree_to(&repo).expect("tree"))
                .expect("find tree");
            let parent = repo.find_commit(base).expect("parent");
            let sig = signature_at(next_commit_time(&repo));
            repo.commit(
                Some("refs/heads/other"),
                &sig,
                &sig,
                "other side",
                &tree,
                &[&parent],
            )
            .expect("other commit")
        };
        let annotated = repo.find_annotated_commit(other_tip).expect("annotated");
        repo.merge(&[&annotated], None, None).expect("merge");
        assert_eq!(repo.state(), RepositoryState::Merge);

        let blocked = git_commit(temp.display(), "merge other".into())
            .err()
            .expect("conflicts block the commit");
        assert!(blocked.contains("conflicts"), "{blocked}");

        write_file(&repo, "f.txt", "resolved\n");
        git_stage(temp.display(), vec!["f.txt".into()]).expect("resolve");
        let result = git_commit(temp.display(), "merge other".into()).expect("commit");
        let merge = repo
            .find_commit(result.id.parse().expect("oid"))
            .expect("merge commit");
        let parents: Vec<git2::Oid> = merge.parent_ids().collect();
        assert_eq!(parents, vec![main_tip, other_tip]);
        assert_eq!(repo.state(), RepositoryState::Clean);
        assert!(!repo.path().join("MERGE_HEAD").exists());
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
