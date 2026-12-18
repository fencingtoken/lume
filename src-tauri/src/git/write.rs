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
use super::diff::{collect_hunks, hunk_support, side_diff, HunkSide, RawHunk};
use super::hooks;
use super::GitCommitResult;

/// Stable error codes. Every write error is "CODE: detail"; the renderer maps
/// the code to localized copy and only falls back to the English detail for
/// errors raised outside this module (workspace scope, repository open).
const E_PATH: &str = "GIT_PATH";
const E_TOO_MANY: &str = "GIT_TOO_MANY";
const E_STATUS: &str = "GIT_STATUS";
const E_INDEX: &str = "GIT_INDEX";
const E_MISSING: &str = "GIT_MISSING";
const E_DISCARD: &str = "GIT_DISCARD";
const E_TRASH: &str = "GIT_TRASH";
const E_MESSAGE_EMPTY: &str = "GIT_MESSAGE_EMPTY";
const E_MESSAGE_LONG: &str = "GIT_MESSAGE_LONG";
const E_CONFLICTS: &str = "GIT_CONFLICTS";
const E_NOTHING_STAGED: &str = "GIT_NOTHING_STAGED";
const E_IDENTITY: &str = "GIT_IDENTITY";
const E_COMMIT: &str = "GIT_COMMIT";
const E_HOOK: &str = "GIT_HOOK";
const E_AMEND: &str = "GIT_AMEND";
const E_AMEND_PUBLISHED: &str = "GIT_AMEND_PUBLISHED";
const E_REPO: &str = "GIT_REPO";
const E_HUNK: &str = "GIT_HUNK";
const E_HUNK_STALE: &str = "GIT_HUNK_STALE";

/// `open_for_write` with its error coded (no repository, not a workspace).
fn open_repo(workspace_path: &str) -> Result<(Repository, PathBuf, String), String> {
    open_for_write(workspace_path).map_err(|e| coded(E_REPO, e))
}

fn coded(code: &str, detail: impl std::fmt::Display) -> String {
    format!("{code}: {detail}")
}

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
    let rel = clean_relative_path(raw).map_err(|e| coded(E_PATH, e))?;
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
    let existing = existing.ok_or_else(|| coded(E_PATH, "This path is outside the workspace"))?;
    let canonical =
        dunce::canonicalize(&existing).map_err(|_| coded(E_PATH, "This path cannot be resolved"))?;
    if !canonical.starts_with(workspace_root) {
        return Err(coded(E_PATH, "This path is outside the workspace"));
    }
    crate::files::scope::require(&canonical).map_err(|e| coded(E_PATH, e))?;
    let repo_rel = repo_path(prefix, &rel);
    if repo_rel.is_empty() {
        return Err(coded(E_PATH, "No file path was given"));
    }
    if repo_rel
        .split('/')
        .any(|part| part.eq_ignore_ascii_case(".git"))
    {
        return Err(coded(E_PATH, "The .git folder cannot be modified"));
    }
    Ok(WriteTarget { rel, repo_rel })
}

fn resolve_write_targets(
    workspace: &Path,
    prefix: &str,
    paths: &[String],
) -> Result<Vec<WriteTarget>, String> {
    if paths.len() > MAX_WRITE_PATHS {
        return Err(coded(E_TOO_MANY, "Too many paths in one request"));
    }
    // Canonicalised once per request rather than once per path.
    let workspace_root = dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let mut seen = std::collections::BTreeSet::new();
    let mut targets = Vec::new();
    for raw in paths {
        let target = resolve_write_target(workspace, &workspace_root, prefix, raw)?;
        if seen.insert(target.repo_rel.clone()) {
            targets.push(target);
        }
    }
    if targets.is_empty() {
        return Err(coded(E_PATH, "No file paths were given"));
    }
    Ok(targets)
}

/// Status entries keyed by their current path and sorted, so each target can
/// find its entries with `sorted_under`.
fn repo_status_entries(repo: &Repository) -> Result<Vec<(String, Status)>, String> {
    let statuses = repo
        .statuses(Some(&mut status_options()))
        .map_err(|e| coded(E_STATUS, format!("Cannot read the git status ({e})")))?;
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
    super::run_write(move || git_stage_sync(workspace_path, paths)).await
}

pub(crate) fn git_stage_sync(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_repo(&workspace_path)?;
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
            return Err(coded(
                E_MISSING,
                format!("{} does not exist in the working tree", target.rel),
            ));
        }
    }

    let mut index = repo
        .index()
        .map_err(|e| coded(E_INDEX, format!("Cannot open the git index ({e})")))?;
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
                first_error
                    .get_or_insert_with(|| coded(E_INDEX, format!("Cannot stage {path} ({error})")));
            }
        }
    }
    if touched > 0 {
        index
            .write()
            .map_err(|e| coded(E_INDEX, format!("Cannot update the git index ({e})")))?;
    } else if let Some(error) = first_error {
        // Nothing changed, so report why instead of a silent no-op. Partial
        // failures keep succeeding so the caller still refreshes the list.
        return Err(error);
    }
    Ok(touched)
}

#[tauri::command]
pub async fn git_unstage(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
    super::run_write(move || git_unstage_sync(workspace_path, paths)).await
}

pub(crate) fn git_unstage_sync(
    workspace_path: String,
    paths: Vec<String>,
) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_repo(&workspace_path)?;
    let targets = resolve_write_targets(&workspace, &prefix, &paths)?;
    let mut index = repo
        .index()
        .map_err(|e| coded(E_INDEX, format!("Cannot open the git index ({e})")))?;
    // Unborn HEAD (fresh repository): every index entry shows up as added, so
    // unstaging simply makes those files untracked again.
    let head_tree = repo.head().ok().and_then(|head| head.peel_to_tree().ok());

    // The staged changes are exactly the HEAD-to-index diff. Walking it (not
    // the index) also finds staged deletions, whose path has left the index,
    // and pairing renames lets the renamed row restore its old path as well.
    let mut diff = repo
        .diff_tree_to_index(head_tree.as_ref(), Some(&index), None)
        .map_err(|e| coded(E_INDEX, format!("Cannot read the staged changes ({e})")))?;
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
                .map_err(|e| coded(E_INDEX, format!("Cannot unstage these paths ({e})")))?;
        }
    }
    index
        .write()
        .map_err(|e| coded(E_INDEX, format!("Cannot update the git index ({e})")))?;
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
    super::run_write(move || git_discard_sync(workspace_path, paths, include_untracked)).await
}

/// Untracked files have no copy anywhere else, so they go to the system
/// Trash (recoverable from Finder) like file-tree deletes, never `remove_file`.
fn move_to_trash(files: &[PathBuf]) -> Result<(), String> {
    trash::delete_all(files).map_err(|e| coded(E_TRASH, format!("Cannot move to the Trash ({e})")))
}

pub(crate) fn git_discard_sync(
    workspace_path: String,
    paths: Vec<String>,
    include_untracked: bool,
) -> Result<usize, String> {
    git_discard_with(workspace_path, paths, include_untracked, move_to_trash)
}

/// The discard itself, with the untracked-file remover injected so unit tests
/// do not fill the developer's Trash with fixture files.
pub(crate) fn git_discard_with(
    workspace_path: String,
    paths: Vec<String>,
    include_untracked: bool,
    remove_untracked: impl Fn(&[PathBuf]) -> Result<(), String>,
) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_repo(&workspace_path)?;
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
            .map_err(|e| coded(E_DISCARD, format!("Cannot discard these changes ({e})")))?;
        changed += checkout_paths.len();
    }

    let mut untracked_files: Vec<PathBuf> = Vec::new();
    for repo_rel in &delete_paths {
        if repo_rel
            .split('/')
            .any(|part| part.eq_ignore_ascii_case(".git"))
        {
            continue;
        }
        let absolute = workdir.join(repo_rel);
        match fs::symlink_metadata(&absolute) {
            // Never remove a directory: an untracked folder is trashed file by
            // file, leaving the folder itself in place.
            Ok(meta) if !meta.is_dir() => untracked_files.push(absolute),
            _ => {}
        }
    }
    if !untracked_files.is_empty() {
        remove_untracked(&untracked_files)?;
        changed += untracked_files.len();
    }

    Ok(changed)
}

/// Files `git commit` removes once the commit that concludes a merge,
/// cherry-pick or revert exists. Rebase and bisect state is left untouched,
/// which is why git2's cleanup_state (it removes those too) is not used.
/// Points HEAD at an existing commit: the branch it is on, or HEAD itself when
/// detached. repo.commit(Some("HEAD"), …) refuses this for a commit that does
/// not have the current tip as its first parent, which an amend always does.
fn move_head(repo: &Repository, oid: git2::Oid) -> Result<(), git2::Error> {
    let head = repo.find_reference("HEAD")?;
    let symbolic = head.symbolic_target().map(str::to_string);
    drop(head);
    match symbolic {
        Some(target) => repo.reference(&target, oid, true, "commit: amend")?,
        None => repo.reference("HEAD", oid, true, "commit: amend")?,
    };
    Ok(())
}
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
    super::run_write(move || git_commit_sync(workspace_path, message)).await
}

/// Replace the tip of the current branch (`git commit --amend`).
///
/// `allow_published` is the renderer's answer to "this commit is already on the
/// remote branch": without it an amend is refused, because rewriting a pushed
/// commit rewrites history someone else may already have.
#[tauri::command]
pub async fn git_amend(
    workspace_path: String,
    message: String,
    allow_published: bool,
) -> Result<GitCommitResult, String> {
    super::run_write(move || git_amend_sync(workspace_path, message, allow_published)).await
}

pub(crate) fn git_commit_sync(
    workspace_path: String,
    message: String,
) -> Result<GitCommitResult, String> {
    finish_commit(workspace_path, message, None)
}

pub(crate) fn git_amend_sync(
    workspace_path: String,
    message: String,
    allow_published: bool,
) -> Result<GitCommitResult, String> {
    finish_commit(workspace_path, message, Some(allow_published))
}

/// True when HEAD is already reachable from its upstream branch, so rewriting
/// it would rewrite published history. A detached HEAD has no upstream and
/// nothing to compare against.
fn upstream_contains_head(repo: &Repository, head: git2::Oid) -> bool {
    let Ok(head_ref) = repo.head() else {
        return false;
    };
    // A detached HEAD is not a branch and has nothing to be published to.
    if !head_ref.is_branch() {
        return false;
    }
    let branch = git2::Branch::wrap(head_ref);
    // Without a configured upstream (or without the remote it names) there is
    // nothing to compare against, and git status would show no upstream either.
    let Ok(upstream) = branch.upstream() else {
        return false;
    };
    match upstream.get().target() {
        // graph_ahead_behind(head, tip) is (commits in HEAD not in tip, commits
        // in tip not in HEAD). Zero commits HEAD has that the remote lacks means
        // the remote already has HEAD (equal tips included). The reverse order
        // asked whether the remote had commits HEAD lacked, which is true for a
        // normal unpushed commit on top of the pushed tip.
        Some(tip) => repo
            .graph_ahead_behind(head, tip)
            .map(|(unpublished, _)| unpublished == 0)
            .unwrap_or(false),
        None => false,
    }
}

/// One commit path for both "commit what is staged" and "amend the tip".
///
/// `amend` carries the caller's consent: `None` commits, `Some(false)` amends
/// but refuses a commit that is already on the remote, `Some(true)` amends
/// regardless.
fn finish_commit(
    workspace_path: String,
    message: String,
    amend: Option<bool>,
) -> Result<GitCommitResult, String> {
    let (mut repo, _workspace, _prefix) = open_repo(&workspace_path)?;
    let message = message.trim();
    if message.is_empty() {
        return Err(coded(E_MESSAGE_EMPTY, "A commit message is required"));
    }
    if message.len() > MAX_COMMIT_MESSAGE {
        return Err(coded(E_MESSAGE_LONG, "The commit message is too long"));
    }

    let state = repo.state();
    // git refuses to amend in the middle of a merge: the merge commit has not
    // been written yet, so there is nothing to replace.
    if amend.is_some() && state == RepositoryState::Merge {
        return Err(coded(
            E_AMEND,
            "Finish the merge before amending the commit",
        ));
    }

    // The commit that concludes a merge must also record the merged heads;
    // committing on HEAD alone silently dropped them and left the merge open.
    let mut merge_heads: Vec<git2::Oid> = Vec::new();
    if state == RepositoryState::Merge {
        repo.mergehead_foreach(|oid| {
            merge_heads.push(*oid);
            true
        })
        .map_err(|e| coded(E_COMMIT, format!("Cannot read the merge heads ({e})")))?;
    }

    let mut index = repo
        .index()
        .map_err(|e| coded(E_INDEX, format!("Cannot open the git index ({e})")))?;
    if index.has_conflicts() {
        return Err(coded(
            E_CONFLICTS,
            "Resolve the merge conflicts before committing",
        ));
    }
    index
        .write()
        .map_err(|e| coded(E_INDEX, format!("Cannot update the git index ({e})")))?;
    let tree_id = index
        .write_tree()
        .map_err(|e| coded(E_COMMIT, format!("Cannot write the staged tree ({e})")))?;
    let tree = repo
        .find_tree(tree_id)
        .map_err(|e| coded(E_COMMIT, format!("Cannot read the staged tree ({e})")))?;

    let parent = repo
        .head()
        .ok()
        .and_then(|reference| reference.target())
        .and_then(|oid| repo.find_commit(oid).ok());
    // The commit being replaced, when this is an amend.
    let replaced = match amend {
        None => None,
        Some(allow_published) => {
            let head = repo
                .head()
                .and_then(|reference| reference.peel_to_commit())
                .map_err(|_| coded(E_AMEND, "There is no commit to amend"))?;
            if !allow_published && upstream_contains_head(&repo, head.id()) {
                return Err(coded(
                    E_AMEND_PUBLISHED,
                    "This commit is already on the remote branch",
                ));
            }
            Some(head)
        }
    };

    match (&parent, &replaced) {
        (_, Some(head)) => {
            // An amend that changes neither the tree nor the message would only
            // move the hash; refuse it instead of rewriting the commit for
            // nothing.
            if head.tree_id() == tree_id && head.message().map(str::trim) == Some(message) {
                return Err(coded(E_AMEND, "There is nothing to amend"));
            }
        }
        (Some(parent), None) => {
            // A merge may legitimately keep HEAD's tree (for example "ours").
            if merge_heads.is_empty() && parent.tree_id() == tree_id {
                return Err(coded(
                    E_NOTHING_STAGED,
                    "There are no staged changes to commit",
                ));
            }
        }
        (None, None) => {
            if index.is_empty() {
                return Err(coded(
                    E_NOTHING_STAGED,
                    "There are no staged changes to commit",
                ));
            }
        }
    }

    // Prefer the repository/global user identity; never invent an author.
    // Resolved before either commit path so a missing identity is reported the
    // same way whether libgit2 or the git binary writes the commit.
    let identity = repo
        .signature()
        .map_err(|_| coded(E_IDENTITY, "Set git user.name and user.email before committing"))?;

    // A repository with commit hooks (pre-commit, commit-msg, …) is committed
    // through the git binary, because libgit2 runs none of them: a commit made
    // here must go through the same lint and message checks as one made in the
    // terminal. Repositories without hooks keep the in-process path, so Lume
    // still needs no git installed (hooks.rs).
    if hooks::commit_hooks_present(&repo) {
        if let (Some(git), Some(workdir)) = (hooks::git_binary(), repo.workdir()) {
            let workdir = workdir.to_path_buf();
            // Release the repository first: git is about to rewrite the index
            // and the refs, and a second handle on the same files is pointless.
            drop(tree);
            drop(parent);
            drop(replaced);
            drop(index);
            drop(repo);
            hooks::run_commit(git, &workdir, message, amend.is_some())
                .map_err(|detail| coded(E_HOOK, detail))?;
            let (repo, _workspace, _prefix) = open_repo(&workspace_path)?;
            let commit = repo
                .head()
                .and_then(|head| head.peel_to_commit())
                .map_err(|e| coded(E_COMMIT, format!("Cannot read the new commit ({e})")))?;
            let summary = commit.summary().filter(|summary| !summary.is_empty());
            return Ok(GitCommitResult {
                id: commit.id().to_string(),
                short_id: short_oid(commit.id()),
                summary: summary.unwrap_or(message).to_string(),
            });
        }
    }

    // An amend keeps the original author (identity and date) and takes the
    // committer from the current config, exactly like git commit --amend.
    let (author, committer) = match &replaced {
        Some(head) => (head.author(), identity),
        None => (identity.clone(), identity),
    };
    let mut parent_commits: Vec<git2::Commit> = match &replaced {
        // The amended commit is dropped; its parents (both of a merge) are kept.
        Some(head) => head.parents().collect(),
        None => parent.into_iter().collect(),
    };
    for oid in &merge_heads {
        let merged = repo
            .find_commit(*oid)
            .map_err(|e| coded(E_COMMIT, format!("Cannot read the merged commit ({e})")))?;
        parent_commits.push(merged);
    }
    let parents: Vec<&git2::Commit> = parent_commits.iter().collect();
    let oid = if replaced.is_some() {
        // libgit2 refuses to move HEAD onto a commit whose first parent is not
        // the current tip: that guard exists for lost updates, and an amend
        // replaces the tip by design. The commit is created on its own and the
        // branch is moved after it, which is all that guard protects.
        let oid = repo
            .commit(None, &author, &committer, message, &tree, &parents)
            .map_err(|e| coded(E_COMMIT, format!("Cannot create the commit ({e})")))?;
        move_head(&repo, oid).map_err(|e| coded(E_COMMIT, format!("Cannot replace the commit ({e})")))?;
        oid
    } else {
        repo.commit(Some("HEAD"), &author, &committer, message, &tree, &parents)
            .map_err(|e| coded(E_COMMIT, format!("Cannot create the commit ({e})")))?
    };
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

// ---------------------------------------------------------------------------
// Per-hunk stage / unstage / discard. The renderer names a hunk by its header
// and body from git_worktree_hunks; the hunk is looked up again in a fresh
// diff, so a file that changed in between is refused (GIT_HUNK_STALE) instead
// of patching the wrong lines. The patch itself is rebuilt from the fresh
// diff's bytes, never from renderer text.
// ---------------------------------------------------------------------------

/// A hunk body larger than this is refused outright (the diff view caps
/// files at ~1.5 MB anyway).
const MAX_HUNK_BODY: usize = 4 * 1024 * 1024;

/// C-style quoting for a patch header path when it needs it.
fn patch_path(prefix: &str, repo_rel: &str) -> String {
    let plain = repo_rel
        .bytes()
        .all(|byte| byte.is_ascii_graphic() && byte != b'"' && byte != b'\\' || byte == b' ');
    if plain {
        return format!("{prefix}{repo_rel}");
    }
    let mut quoted = String::from("\"");
    quoted.push_str(prefix);
    for byte in repo_rel.bytes() {
        match byte {
            b'"' => quoted.push_str("\\\""),
            b'\\' => quoted.push_str("\\\\"),
            b'\t' => quoted.push_str("\\t"),
            b'\n' => quoted.push_str("\\n"),
            0x20..=0x7e => quoted.push(byte as char),
            _ => quoted.push_str(&format!("\\{byte:03o}")),
        }
    }
    quoted.push('"');
    quoted
}

/// The hunk turned around: old and new ranges swapped, "+" and "-" swapped.
/// Inside each run of changed lines the (new) removals go first, and a
/// "\\ No newline at end of file" marker stays with the line it describes;
/// libgit2 rejects a hunk that adds lines before removing them past such a
/// marker.
fn reversed_hunk_patch(hunk: &RawHunk) -> Vec<u8> {
    let mut out = format!(
        "@@ -{},{} +{},{} @@\n",
        hunk.new_start, hunk.new_lines, hunk.old_start, hunk.old_lines
    )
    .into_bytes();
    let body_start = hunk
        .patch
        .iter()
        .position(|byte| *byte == b'\n')
        .map(|index| index + 1)
        .unwrap_or(hunk.patch.len());
    // (prefix, rest of the line including "\n" and any marker line after it)
    let mut lines: Vec<(u8, Vec<u8>)> = Vec::new();
    for raw in hunk.patch[body_start..].split_inclusive(|byte| *byte == b'\n') {
        match raw.first() {
            Some(b'\\') => {
                if let Some(last) = lines.last_mut() {
                    last.1.extend_from_slice(raw);
                }
            }
            Some(prefix) => lines.push((*prefix, raw[1..].to_vec())),
            None => {}
        }
    }
    let mut removed: Vec<(u8, Vec<u8>)> = Vec::new();
    let mut added: Vec<(u8, Vec<u8>)> = Vec::new();
    let flush = |out: &mut Vec<u8>, removed: &mut Vec<(u8, Vec<u8>)>, added: &mut Vec<(u8, Vec<u8>)>| {
        for (prefix, rest) in removed.drain(..).chain(added.drain(..)) {
            out.push(prefix);
            out.extend_from_slice(&rest);
        }
    };
    for (prefix, rest) in lines {
        match prefix {
            b'+' => removed.push((b'-', rest)),
            b'-' => added.push((b'+', rest)),
            other => {
                flush(&mut out, &mut removed, &mut added);
                out.push(other);
                out.extend_from_slice(&rest);
            }
        }
    }
    flush(&mut out, &mut removed, &mut added);
    out
}

fn single_hunk_patch(repo_rel: &str, hunk_bytes: &[u8]) -> Vec<u8> {
    let a = patch_path("a/", repo_rel);
    let b = patch_path("b/", repo_rel);
    let mut patch = format!("diff --git {a} {b}\n--- {a}\n+++ {b}\n").into_bytes();
    patch.extend_from_slice(hunk_bytes);
    patch
}

#[tauri::command]
pub async fn git_apply_hunk(
    workspace_path: String,
    rel_path: String,
    side: String,
    op: String,
    header: String,
    body: String,
) -> Result<(), String> {
    super::run_write(move || {
        git_apply_hunk_sync(workspace_path, rel_path, side, op, header, body)
    })
    .await
}

pub(crate) fn git_apply_hunk_sync(
    workspace_path: String,
    rel_path: String,
    side: String,
    op: String,
    header: String,
    body: String,
) -> Result<(), String> {
    if body.len() > MAX_HUNK_BODY || header.len() > 4096 {
        return Err(coded(E_HUNK, "This hunk is too large"));
    }
    let side = HunkSide::parse(&side).ok_or_else(|| coded(E_HUNK, "Unknown diff side"))?;
    // stage: index -> worktree hunk onto the index; discard: the same hunk
    // reversed onto the worktree; unstage: HEAD -> index hunk reversed onto
    // the index.
    let (location, reverse) = match (side, op.as_str()) {
        (HunkSide::Unstaged, "stage") => (git2::ApplyLocation::Index, false),
        (HunkSide::Unstaged, "discard") => (git2::ApplyLocation::WorkDir, true),
        (HunkSide::Staged, "unstage") => (git2::ApplyLocation::Index, true),
        _ => return Err(coded(E_HUNK, "This hunk action does not apply to that side")),
    };
    let (repo, workspace, prefix) = open_repo(&workspace_path)?;
    let workspace_root = dunce::canonicalize(&workspace).unwrap_or_else(|_| workspace.clone());
    let target = resolve_write_target(&workspace, &workspace_root, &prefix, &rel_path)?;
    if let Some(reason) = hunk_support(&repo, &target.repo_rel) {
        return Err(coded(
            E_HUNK,
            format!("Hunk actions are not available for this file ({reason})"),
        ));
    }
    let diff = side_diff(&repo, &target.repo_rel, side)
        .map_err(|e| coded(E_STATUS, format!("Cannot compute the diff ({e})")))?;
    let (hunks, binary) =
        collect_hunks(&diff).map_err(|e| coded(E_STATUS, format!("Cannot read the diff ({e})")))?;
    if binary {
        return Err(coded(E_HUNK, "Hunk actions are not available for binary files"));
    }
    let hunk = hunks
        .iter()
        .find(|hunk| hunk.header == header.trim_end() && hunk.body == body)
        .ok_or_else(|| coded(E_HUNK_STALE, "The file changed since this diff was shown"))?;
    let hunk_bytes = if reverse {
        reversed_hunk_patch(hunk)
    } else {
        hunk.patch.clone()
    };
    let patch = single_hunk_patch(&target.repo_rel, &hunk_bytes);
    let parsed = git2::Diff::from_buffer(&patch)
        .map_err(|e| coded(E_HUNK, format!("Cannot build the hunk patch ({e})")))?;
    repo.apply(&parsed, location, None).map_err(|e| {
        if e.code() == git2::ErrorCode::ApplyFail || e.class() == git2::ErrorClass::Patch {
            coded(E_HUNK_STALE, format!("The hunk no longer applies ({e})"))
        } else {
            coded(E_HUNK, format!("Cannot apply the hunk ({e})"))
        }
    })?;
    if matches!(location, git2::ApplyLocation::Index) {
        // git_apply updates the repository's index in memory; persist it.
        repo.index()
            .and_then(|mut index| index.write())
            .map_err(|e| coded(E_INDEX, format!("Cannot update the git index ({e})")))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;
    // The command wrappers above only forward to the blocking pool; the tests
    // exercise the synchronous implementations directly.
    use super::{
        git_amend_sync as git_amend, git_commit_sync as git_commit, git_discard_with,
        git_stage_sync as git_stage, git_unstage_sync as git_unstage,
    };

    /// Same discard as the command, but fixtures are removed instead of being
    /// moved to the developer's Trash.
    fn git_discard(
        workspace_path: String,
        paths: Vec<String>,
        include_untracked: bool,
    ) -> Result<usize, String> {
        git_discard_with(workspace_path, paths, include_untracked, |files| {
            for file in files {
                fs::remove_file(file).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }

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

        let entries = git_status_sync(temp.display()).expect("status");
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
        let entries = git_status_sync(temp.display()).expect("status");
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
        assert!(git_status_sync(temp.display())
            .expect("status")
            .is_empty());

        // Stage a fresh edit and unstage it again: the file stays tracked and
        // modified in the worktree, but leaves the index.
        write_file(&repo, "src/app.ts", "three\n");
        git_stage(temp.display(), vec!["src/app.ts".into()]).expect("stage edit");
        let unstaged = git_unstage(temp.display(), vec!["src/app.ts".into()]).expect("unstage");
        assert_eq!(unstaged, 1);
        let entries = git_status_sync(temp.display()).expect("status");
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
        let entries = git_status_sync(temp.display()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "draft.md" && entry.staged && entry.status == "added"));

        // No HEAD exists yet, so unstage falls back to removing the index entry.
        assert_eq!(
            git_unstage(temp.display(), vec!["draft.md".into()]).expect("unstage"),
            1
        );
        let entries = git_status_sync(temp.display()).expect("status");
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
        let remaining = git_status_sync(temp.display()).expect("status");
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
    fn untracked_discard_hands_files_to_the_remover_and_reports_its_failure() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        write_file(&repo, "notes/scratch.txt", "scratch\n");

        let seen = std::cell::RefCell::new(Vec::new());
        let error = git_discard_with(temp.display(), vec!["notes".into()], true, |files| {
            seen.borrow_mut().extend(files.iter().cloned());
            Err("GIT_TRASH: Cannot move to the Trash (denied)".into())
        })
        .expect_err("remover failure surfaces");
        assert!(error.starts_with("GIT_TRASH:"), "{error}");
        let seen = seen.into_inner();
        assert_eq!(seen.len(), 1);
        assert!(seen[0].ends_with("notes/scratch.txt"), "{seen:?}");
        // The failed remover left the file where it was.
        assert!(workdir.join("notes/scratch.txt").exists());
    }

    fn staged_status(temp: &TempDir, rel: &str) -> Option<String> {
        git_status_sync(temp.display())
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
        let entries = git_status_sync(temp.display()).expect("status");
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
        // "*" cannot appear in a Windows file name; the other patterns can.
        let names: &[&str] = if cfg!(windows) {
            &["a1.txt", "a[1].txt", "x.txt", "!x.txt"]
        } else {
            &["a1.txt", "a[1].txt", "*.txt", "x.txt", "!x.txt"]
        };
        for name in names {
            write_file(&repo, name, "original\n");
        }
        commit_all(&repo, "initial");
        for name in names {
            write_file(&repo, name, "edited\n");
        }
        let read = |name: &str| fs::read_to_string(workdir.join(name)).unwrap();

        // As pathspecs these also matched a1.txt, every .txt file, or
        // everything but x.txt.
        for name in names.iter().copied().filter(|name| !matches!(*name, "a1.txt" | "x.txt")) {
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

        let empty = git_commit(temp.display(), "   ".into()).err().expect("empty message");
        assert!(empty.starts_with("GIT_MESSAGE_EMPTY:"), "{empty}");
        let nothing = git_commit(temp.display(), "nothing staged".into())
            .err()
            .expect("nothing staged");
        assert!(nothing.starts_with("GIT_NOTHING_STAGED:"), "{nothing}");

        write_file(&repo, "a.txt", "b\n");
        git_stage(temp.display(), vec!["a.txt".into()]).expect("stage");
        let result = git_commit(temp.display(), "update a.txt".into()).expect("commit");
        assert_eq!(result.summary, "update a.txt");
        assert!(git_status_sync(temp.display())
            .expect("status")
            .is_empty());
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log[0].id, result.id);
    }

    /// A commit hook is the one thing libgit2 cannot do, so a repository that
    /// has one commits through the git binary. These tests need that binary;
    /// the ones that cannot find it are skipped rather than failed.
    fn hook_git_binary() -> Option<&'static Path> {
        super::super::hooks::git_binary()
    }

    #[test]
    fn a_refusing_pre_commit_hook_blocks_the_commit() {
        let Some(_) = hook_git_binary() else { return };
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        let before = head_id(&repo);

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        install_hook(
            &repo,
            "pre-commit",
            "#!/bin/sh\necho 'lint-staged: a.txt is not formatted' >&2\nexit 1\n",
        );
        drop(repo);

        let error = match git_commit(temp.display(), "update a.txt".into()) {
            Ok(result) => panic!("the refusing hook let a commit through: {}", result.id),
            Err(error) => error,
        };
        assert!(error.starts_with("GIT_HOOK:"), "{error}");
        assert!(error.contains("not formatted"), "{error}");
        let repo = Repository::open(temp.path()).expect("reopen");
        assert_eq!(head_id(&repo), before, "HEAD moved despite the refusing hook");
    }

    #[test]
    fn a_passing_hook_runs_and_the_commit_lands() {
        let Some(_) = hook_git_binary() else { return };
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        let marker = temp.path().join("hook-ran");
        // The hook calls git itself, the way a husky or lefthook shim does: the
        // child PATH must carry a git binary, not just the one used to commit.
        install_hook(
            &repo,
            "pre-commit",
            &format!(
                "#!/bin/sh\nset -e\ngit rev-parse --git-dir > /dev/null\nprintf ran > '{}'\n",
                marker.display()
            ),
        );
        drop(repo);

        let result = git_commit(temp.display(), "update a.txt".into()).expect("commit");
        assert_eq!(result.summary, "update a.txt");
        assert!(marker.is_file(), "the pre-commit hook did not run");
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log[0].id, result.id);
    }

    #[test]
    fn a_commit_msg_hook_rewrites_the_message() {
        let Some(_) = hook_git_binary() else { return };
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        install_hook(
            &repo,
            "commit-msg",
            "#!/bin/sh\nprintf 'refactor: renamed by the hook\\n' > \"$1\"\n",
        );
        drop(repo);

        let result = git_commit(temp.display(), "feat: original".into()).expect("commit");
        assert_eq!(result.summary, "refactor: renamed by the hook");
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log[0].summary, "refactor: renamed by the hook");
    }

    #[test]
    fn amend_replaces_the_tip_and_keeps_its_parents() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        let first = stage_commit(&repo, "first");
        write_file(&repo, "b.txt", "b\n");
        stage(&repo, "b.txt");
        let tip = stage_commit(&repo, "second");

        write_file(&repo, "b.txt", "changed\n");
        stage(&repo, "b.txt");
        let amended = git_amend(temp.display(), "second, reworded".into(), false).expect("amend");
        assert_ne!(amended.id, tip.to_string());
        assert_eq!(amended.summary, "second, reworded");

        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log[0].id, amended.id);
        assert_eq!(log[1].id, first.to_string(), "the parent was rewritten away");
        let repo = Repository::open(temp.path()).expect("reopen");
        let head = repo.head().expect("head").peel_to_commit().expect("commit");
        let parents: Vec<_> = head.parent_ids().collect();
        assert_eq!(parents, vec![first], "amend must keep the original parent");
    }

    #[test]
    fn amend_keeps_the_author_and_takes_a_new_committer() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        let original = stage_commit(&repo, "first").to_string();

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        git_amend(temp.display(), "first, reworded".into(), false).expect("amend");

        let repo = Repository::open(temp.path()).expect("reopen");
        let before = repo.find_commit(git2::Oid::from_str(&original).expect("oid")).expect("old");
        let after = repo.head().expect("head").peel_to_commit().expect("commit");
        assert_eq!(after.author().when(), before.author().when());
        assert_eq!(after.author().name(), before.author().name());
        assert_ne!(after.committer().when(), before.committer().when());
    }

    #[test]
    fn amend_needs_a_commit_and_something_to_change() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");

        let unborn = git_amend(temp.display(), "first".into(), false).err().expect("unborn");
        assert!(unborn.starts_with("GIT_AMEND:"), "{unborn}");

        stage_commit(&repo, "first");
        // Same tree, same message: only the hash would move.
        let unchanged = git_amend(temp.display(), "first".into(), false)
            .err()
            .expect("nothing to amend");
        assert!(unchanged.starts_with("GIT_AMEND:"), "{unchanged}");

        // Rewording alone is the point of an amend and must go through.
        let reworded = git_amend(temp.display(), "first, reworded".into(), false).expect("reword");
        assert_eq!(reworded.summary, "first, reworded");
    }

    #[test]
    fn amend_refuses_a_published_commit_until_allowed() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        let tip = stage_commit(&repo, "first");
        // A real remote plus a tracking branch whose tip is HEAD: the commit is
        // on the remote, so rewriting it would rewrite published history.
        repo.remote("origin", "https://example.invalid/lume.git")
            .expect("remote");
        {
            let mut config = repo.config().expect("config");
            config.set_str("branch.main.remote", "origin").expect("remote");
            config.set_str("branch.main.merge", "refs/heads/main").expect("merge");
        }
        repo.reference("refs/remotes/origin/main", tip, true, "test")
            .expect("remote ref");

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        let refused = git_amend(temp.display(), "first, reworded".into(), false)
            .err()
            .expect("published");
        assert!(refused.starts_with("GIT_AMEND_PUBLISHED:"), "{refused}");
        let allowed = git_amend(temp.display(), "first, reworded".into(), true).expect("amend");
        assert_eq!(allowed.summary, "first, reworded");
    }

    /// A local commit on top of the pushed tip has not been published yet:
    /// the upstream lacks it, so amending it must not ask for confirmation.
    /// graph_ahead_behind(tip, head) used to answer this backwards and refused.
    #[test]
    fn amend_allows_an_unpushed_commit_ahead_of_the_upstream() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        let pushed = stage_commit(&repo, "first");
        repo.remote("origin", "https://example.invalid/lume.git")
            .expect("remote");
        {
            let mut config = repo.config().expect("config");
            config.set_str("branch.main.remote", "origin").expect("remote");
            config.set_str("branch.main.merge", "refs/heads/main").expect("merge");
        }
        // The upstream tip is the first commit; HEAD then moves one commit ahead.
        repo.reference("refs/remotes/origin/main", pushed, true, "test")
            .expect("remote ref");
        write_file(&repo, "b.txt", "b\n");
        stage(&repo, "b.txt");
        let local = stage_commit(&repo, "second");
        assert_ne!(local, pushed);

        write_file(&repo, "b.txt", "b edited\n");
        stage(&repo, "b.txt");
        let amended = git_amend(temp.display(), "second, reworded".into(), false)
            .expect("an unpushed commit must be amendable without confirmation");
        assert_eq!(amended.summary, "second, reworded");
        assert_ne!(amended.id, local.to_string());
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].id, pushed.to_string());
    }

    /// HEAD behind its upstream is still reachable from the remote (a pushed
    /// commit, with the remote merely ahead): rewriting it rewrites published
    /// history, so the refusal applies there too.
    #[test]
    fn amend_refuses_a_commit_the_upstream_is_ahead_of() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        let published = stage_commit(&repo, "first");
        repo.remote("origin", "https://example.invalid/lume.git")
            .expect("remote");
        {
            let mut config = repo.config().expect("config");
            config.set_str("branch.main.remote", "origin").expect("remote");
            config.set_str("branch.main.merge", "refs/heads/main").expect("merge");
        }
        // Upstream has one commit HEAD does not: HEAD is an ancestor of the tip.
        write_file(&repo, "remote.txt", "remote\n");
        stage(&repo, "remote.txt");
        let remote_tip = stage_commit(&repo, "remote only");
        repo.reference("refs/remotes/origin/main", remote_tip, true, "test")
            .expect("remote ref");
        // Move HEAD back to the published commit while keeping its object.
        let published_commit = repo.find_commit(published).expect("published");
        repo.reset(published_commit.as_object(), git2::ResetType::Hard, None)
            .expect("reset to published");

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        let refused = git_amend(temp.display(), "first, reworded".into(), false)
            .err()
            .expect("a commit the remote already has must be refused");
        assert!(refused.starts_with("GIT_AMEND_PUBLISHED:"), "{refused}");
    }

    #[test]
    fn amend_runs_the_hooks_through_the_git_binary() {
        let Some(_) = hook_git_binary() else { return };
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "a\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "first");

        write_file(&repo, "a.txt", "b\n");
        stage(&repo, "a.txt");
        install_hook(
            &repo,
            "commit-msg",
            "#!/bin/sh\nprintf 'refactor: renamed by the hook\\n' > \"$1\"\n",
        );
        drop(repo);

        let result = git_amend(temp.display(), "feat: original".into(), false).expect("amend");
        assert_eq!(result.summary, "refactor: renamed by the hook");
        let log = git_log_sync(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 1, "the amend added a commit instead of replacing it");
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
        let escaped = git_discard(temp.display(), vec!["../escape.txt".into()], true)
            .expect_err("escape");
        assert!(escaped.starts_with("GIT_"), "write errors carry a code: {escaped}");
        assert!(git_stage(temp.display(), vec![".git/config".into()]).is_err());
        assert!(outside.exists());
        let _ = fs::remove_file(outside);
    }
}


#[cfg(test)]
mod hunk_tests {
    use super::super::diff::{git_worktree_hunks_sync, GitHunk, GitHunkSet};
    use super::super::test_support::*;
    use super::*;

    fn lines(count: usize) -> Vec<String> {
        (1..=count).map(|n| format!("line {n}")).collect()
    }

    fn join(lines: &[String], eol: &str) -> String {
        let mut text = lines.join(eol);
        text.push_str(eol);
        text
    }

    fn index_text(repo: &Repository, rel: &str) -> String {
        let mut index = repo.index().expect("index");
        index.read(true).expect("reload index");
        let entry = index.get_path(Path::new(rel), 0).expect("index entry");
        let blob = repo.find_blob(entry.id).expect("blob");
        String::from_utf8(blob.content().to_vec()).expect("utf8")
    }

    fn worktree_text(repo: &Repository, rel: &str) -> String {
        fs::read_to_string(repo.workdir().unwrap().join(rel)).expect("read worktree")
    }

    fn hunks(temp: &TempDir, rel: &str) -> GitHunkSet {
        git_worktree_hunks_sync(temp.display(), rel.into()).expect("hunks")
    }

    fn apply(temp: &TempDir, rel: &str, hunk: &GitHunk, op: &str) -> Result<(), String> {
        git_apply_hunk_sync(
            temp.display(),
            rel.into(),
            hunk.side.clone(),
            op.into(),
            hunk.header.clone(),
            hunk.body.clone(),
        )
    }

    /// 30 lines with edits on lines 2, 15 and 28: three separate hunks.
    fn three_hunk_repo(temp: &TempDir, rel: &str, eol: &str) -> (Repository, Vec<String>, Vec<String>) {
        let repo = init_repo(temp);
        let base = lines(30);
        write_file(&repo, rel, &join(&base, eol));
        commit_all(&repo, "initial");
        let mut edited = base.clone();
        edited[1] = "line 2 edited".into();
        edited[14] = "line 15 edited".into();
        edited[27] = "line 28 edited".into();
        write_file(&repo, rel, &join(&edited, eol));
        (repo, base, edited)
    }

    #[test]
    fn stages_only_the_middle_hunk_and_unstages_it_again() {
        let temp = TempDir::new();
        let (repo, base, edited) = three_hunk_repo(&temp, "notes.txt", "\n");
        let listed = hunks(&temp, "notes.txt");
        assert_eq!(listed.unsupported, None);
        assert_eq!(listed.unstaged.len(), 3, "{:?}", listed.unstaged);
        assert!(listed.staged.is_empty());
        assert_eq!(listed.unstaged[1].anchor_line, 12, "context starts 3 lines above");

        apply(&temp, "notes.txt", &listed.unstaged[1], "stage").expect("stage middle");
        let mut expected = base.clone();
        expected[14] = "line 15 edited".into();
        assert_eq!(index_text(&repo, "notes.txt"), join(&expected, "\n"));
        assert_eq!(worktree_text(&repo, "notes.txt"), join(&edited, "\n"));

        let after = hunks(&temp, "notes.txt");
        assert_eq!(after.unstaged.len(), 2);
        assert_eq!(after.staged.len(), 1);
        // The staged hunk sits where the worktree shows it.
        assert_eq!(after.staged[0].anchor_line, 12);

        apply(&temp, "notes.txt", &after.staged[0], "unstage").expect("unstage");
        assert_eq!(index_text(&repo, "notes.txt"), join(&base, "\n"));
        let back = hunks(&temp, "notes.txt");
        assert_eq!((back.unstaged.len(), back.staged.len()), (3, 0));
    }

    #[test]
    fn discards_one_hunk_and_keeps_the_others() {
        let temp = TempDir::new();
        let (repo, _base, edited) = three_hunk_repo(&temp, "notes.txt", "\n");
        let listed = hunks(&temp, "notes.txt");
        apply(&temp, "notes.txt", &listed.unstaged[0], "discard").expect("discard first");
        let mut expected = edited.clone();
        expected[1] = "line 2".into();
        assert_eq!(worktree_text(&repo, "notes.txt"), join(&expected, "\n"));
        assert_eq!(hunks(&temp, "notes.txt").unstaged.len(), 2);
        // Wrong side / op pairs are refused.
        let error = apply(&temp, "notes.txt", &listed.unstaged[1], "unstage").unwrap_err();
        assert!(error.starts_with("GIT_HUNK:"), "{error}");
    }

    #[test]
    fn a_hunk_from_an_older_listing_is_refused_as_stale() {
        let temp = TempDir::new();
        let (repo, _base, mut edited) = three_hunk_repo(&temp, "notes.txt", "\n");
        let listed = hunks(&temp, "notes.txt");
        edited[14] = "line 15 edited twice".into();
        write_file(&repo, "notes.txt", &join(&edited, "\n"));
        let error = apply(&temp, "notes.txt", &listed.unstaged[1], "stage").unwrap_err();
        assert!(error.starts_with("GIT_HUNK_STALE:"), "{error}");
        let discard = apply(&temp, "notes.txt", &listed.unstaged[1], "discard").unwrap_err();
        assert!(discard.starts_with("GIT_HUNK_STALE:"), "{discard}");
        // Nothing was written.
        assert_eq!(worktree_text(&repo, "notes.txt"), join(&edited, "\n"));
        assert!(hunks(&temp, "notes.txt").staged.is_empty());
        // The untouched hunks of the old listing still apply.
        apply(&temp, "notes.txt", &listed.unstaged[0], "stage").expect("first hunk still current");
    }

    #[test]
    fn crlf_files_keep_their_line_endings() {
        let temp = TempDir::new();
        let (repo, base, edited) = three_hunk_repo(&temp, "win.txt", "\r\n");
        let listed = hunks(&temp, "win.txt");
        assert_eq!(listed.unstaged.len(), 3);
        apply(&temp, "win.txt", &listed.unstaged[2], "stage").expect("stage last");
        let mut expected = base.clone();
        expected[27] = "line 28 edited".into();
        assert_eq!(index_text(&repo, "win.txt"), join(&expected, "\r\n"));
        apply(&temp, "win.txt", &listed.unstaged[0], "discard").expect("discard first");
        let mut worktree = edited.clone();
        worktree[1] = "line 2".into();
        assert_eq!(worktree_text(&repo, "win.txt"), join(&worktree, "\r\n"));
    }

    #[test]
    fn missing_final_newline_and_spaced_paths_round_trip() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "dir/my file.txt", "one\ntwo\nthree");
        commit_all(&repo, "initial");
        write_file(&repo, "dir/my file.txt", "one\ntwo\nthree!");
        let listed = hunks(&temp, "dir/my file.txt");
        assert_eq!(listed.unstaged.len(), 1);
        assert!(listed.unstaged[0].body.contains("No newline"), "{}", listed.unstaged[0].body);
        apply(&temp, "dir/my file.txt", &listed.unstaged[0], "stage").expect("stage");
        assert_eq!(index_text(&repo, "dir/my file.txt"), "one\ntwo\nthree!");
        let staged = hunks(&temp, "dir/my file.txt");
        apply(&temp, "dir/my file.txt", &staged.staged[0], "unstage").expect("unstage");
        assert_eq!(index_text(&repo, "dir/my file.txt"), "one\ntwo\nthree");
        let again = hunks(&temp, "dir/my file.txt");
        apply(&temp, "dir/my file.txt", &again.unstaged[0], "discard").expect("discard");
        assert_eq!(worktree_text(&repo, "dir/my file.txt"), "one\ntwo\nthree");
    }

    #[test]
    fn new_untracked_and_unsafe_paths_have_no_hunk_actions() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "kept.txt", "a\n");
        commit_all(&repo, "initial");
        write_file(&repo, "fresh.txt", "new\n");
        assert_eq!(hunks(&temp, "fresh.txt").unsupported.as_deref(), Some("untracked"));
        stage(&repo, "fresh.txt");
        assert_eq!(hunks(&temp, "fresh.txt").unsupported.as_deref(), Some("new"));
        let fake = GitHunk {
            id: String::new(),
            side: "unstaged".into(),
            header: "@@ -1 +1 @@".into(),
            old_start: 1,
            old_lines: 1,
            new_start: 1,
            new_lines: 1,
            anchor_line: 1,
            body: "-a\n+b\n".into(),
        };
        let error = apply(&temp, "fresh.txt", &fake, "stage").unwrap_err();
        assert!(error.starts_with("GIT_HUNK:"), "{error}");
        for bad in ["../outside.txt", "/etc/passwd", ".git/config"] {
            let error = apply(&temp, bad, &fake, "stage").unwrap_err();
            assert!(error.starts_with("GIT_PATH:"), "{bad}: {error}");
        }
    }
}
