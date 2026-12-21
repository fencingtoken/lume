//! Repository discovery and helpers shared by the git command modules.
//!
//! Internal to the git module: opening a workspace repository, mapping
//! workspace-relative paths to workdir-relative paths, and the cheap status and
//! blob helpers used by more than one sibling module.

use git2::{Delta, Oid, Repository, Status, StatusOptions};
use std::path::{Path, PathBuf};

use super::types::GitWorktree;
use super::worktree_cache;

/// Hard cap for one side of a text diff (1.5 MiB). Larger blobs are truncated.
pub(super) const MAX_DIFF_BYTES: usize = 1_572_864;
/// Bytes inspected when deciding whether a blob is binary.
const BINARY_PROBE: usize = 8 * 1024;
/// Git treats blobs above core.bigFileThreshold (512 MiB by default) as
/// binary. Doing the same avoids inflating a multi-gigabyte object only to
/// show a truncated prefix of it.
const BIG_FILE_THRESHOLD: usize = 512 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Repository discovery and path mapping
// ---------------------------------------------------------------------------

pub(super) fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).replace('\0', "")
}

pub(super) fn path_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub(super) fn short_oid(oid: Oid) -> String {
    let full = oid.to_string();
    full.chars().take(7).collect()
}

fn confirm_dir(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("No workspace path was given".into());
    }
    let canonical = dunce::canonicalize(trimmed)
        .map_err(|_| "The workspace folder cannot be opened".to_string())?;
    if !canonical.is_dir() {
        return Err("The workspace path is not a folder".into());
    }
    crate::files::scope::require(&canonical)?;
    Ok(canonical)
}

pub(super) fn open_repo(workspace_path: &str) -> Result<(Repository, PathBuf), String> {
    let workspace = confirm_dir(workspace_path)?;
    let repo = Repository::discover(&workspace)
        .map_err(|_| "This folder is not inside a git repository".to_string())?;
    Ok((repo, workspace))
}

pub(super) fn canonical_workdir(repo: &Repository) -> Result<PathBuf, String> {
    let workdir = repo
        .workdir()
        .ok_or_else(|| "This repository has no working tree".to_string())?;
    Ok(dunce::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf()))
}

/// Every worktree of the repository, current first, then the main worktree,
/// then the rest by folder name. Linked worktrees keep their git metadata in
/// the common git dir, so the main checkout is opened from `commondir()` and
/// each linked one through `repo.worktrees()`. Unreadable or missing
/// worktrees (prunable entries) are left out.
///
/// The per-worktree dirty check is a full status walk, and a repository can
/// have a dozen linked checkouts: one after another they add up (nine
/// worktrees measured ~290 ms warm and ~730 ms cold in a release build, about
/// 30-45 ms per checkout). The walks are independent and I/O-bound, so they
/// run on a small pool. A checkout whose root is covered by a running watcher
/// is not walked again until its metadata stamp changes, its watcher reports a
/// path inside it, or its cached flag expires (see [`super::worktree_cache`]);
/// a worktree nobody watches is always walked. The result is merged back in
/// listing order and is exactly the same as the sequential pass.
pub(super) fn list_worktrees(repo: &Repository) -> Vec<GitWorktree> {
    let current = repo
        .workdir()
        .and_then(|workdir| dunce::canonicalize(workdir).ok());
    // (path, branch, head, is_main, repository) — the repository is kept so
    // the dirty checks can run in parallel below.
    let mut entries: Vec<(PathBuf, Option<String>, String, bool, Repository)> = Vec::new();
    let mut seen: Vec<PathBuf> = Vec::new();

    // The main worktree owns the common dir. A bare repository has none.
    if let Ok(main) = Repository::open(repo.commondir()) {
        if let Some(workdir) = main.workdir() {
            let path = dunce::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
            if path.is_dir() {
                let (branch, head) = worktree_head(&main);
                seen.push(path.clone());
                entries.push((path, branch, head, true, main));
            }
        }
    }

    if let Ok(names) = repo.worktrees() {
        for name in names.iter().flatten() {
            let Ok(worktree) = repo.find_worktree(name) else {
                continue;
            };
            let Ok(linked) = Repository::open_from_worktree(&worktree) else {
                continue;
            };
            let Some(workdir) = linked.workdir() else {
                continue;
            };
            let path = dunce::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
            if !path.is_dir() || seen.contains(&path) {
                continue;
            }
            let (branch, head) = worktree_head(&linked);
            seen.push(path.clone());
            entries.push((path, branch, head, false, linked));
        }
    }

    let (metas, repos): (Vec<_>, Vec<_>) = entries
        .into_iter()
        .map(|(path, branch, head, is_main, repository)| {
            ((path, branch, head, is_main), repository)
        })
        .unzip();
    let targets: Vec<(PathBuf, Repository)> = metas
        .iter()
        .map(|(path, _, _, _)| path.clone())
        .zip(repos)
        .collect();
    let listed: Vec<PathBuf> = targets.iter().map(|(path, _)| path.clone()).collect();
    let common = dunce::canonicalize(repo.commondir()).unwrap_or_else(|_| repo.commondir().to_path_buf());
    worktree_cache::retain_worktrees(&common, &listed);
    let dirty = worktree_dirty_flags(targets);
    let mut worktrees: Vec<GitWorktree> = metas
        .into_iter()
        .zip(dirty)
        .map(|((path, branch, head, is_main), dirty)| GitWorktree {
            name: path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| path_string(&path)),
            is_current: current.as_deref() == Some(path.as_path()),
            is_main,
            dirty,
            path: path_string(&path),
            branch,
            head,
        })
        .collect();
    worktrees.sort_by(|a, b| {
        b.is_current
            .cmp(&a.is_current)
            .then_with(|| b.is_main.cmp(&a.is_main))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.path.cmp(&b.path))
    });
    worktrees
}

/// How many status walks one worktree listing may run at the same time. The
/// walks are independent and mostly wait on the filesystem; four keeps a
/// repository with a dozen linked checkouts fast without flooding the disk or
/// starving the rest of the app (the same cap blame uses for its workers).
const WORKTREE_STATUS_WORKERS: usize = 4;

/// Dirty flag per worktree, index-aligned with `worktrees`. The walks run on a
/// small worker pool; a single worktree stays on the calling thread. A broken
/// or unreadable index reads as clean, like `git_info_sync` does, and the row
/// still lists.
fn worktree_dirty_flags(worktrees: Vec<(PathBuf, Repository)>) -> Vec<bool> {
    let count = worktrees.len();
    if count <= 1 {
        return worktrees
            .into_iter()
            .map(|(path, repo)| worktree_dirty(&path, &repo))
            .collect();
    }
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .clamp(1, WORKTREE_STATUS_WORKERS)
        .min(count);
    // Round-robin buckets so several slow checkouts are spread over workers.
    let mut buckets: Vec<Vec<(usize, PathBuf, Repository)>> =
        (0..workers).map(|_| Vec::new()).collect();
    for (index, (path, repo)) in worktrees.into_iter().enumerate() {
        buckets[index % workers].push((index, path, repo));
    }
    let mut flags = vec![false; count];
    std::thread::scope(|scope| {
        let handles: Vec<_> = buckets
            .into_iter()
            .map(|bucket| {
                scope.spawn(move || {
                    bucket
                        .into_iter()
                        .map(|(index, path, repo)| (index, worktree_dirty(&path, &repo)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for handle in handles {
            // A panicking worker (a libgit2 abort) must not take the popover
            // down with it: its worktrees simply read as clean.
            if let Ok(results) = handle.join() {
                for (index, dirty) in results {
                    flags[index] = dirty;
                }
            }
        }
    });
    flags
}

/// One worktree's dirty flag, served from [`super::worktree_cache`] when the
/// checkout is watched and its metadata fingerprint still matches.
fn worktree_dirty(path: &Path, repo: &Repository) -> bool {
    if !worktree_cache::is_covered(path) {
        // No watcher means no way to hear about a tracked-file edit or a new
        // untracked file, so an unwatched checkout is always walked fresh.
        #[cfg(test)]
        worktree_cache::note_scan(path);
        return has_changes(repo).unwrap_or(false);
    }
    // Read the invalidation epoch before taking the stamp and walking: an
    // event handled while we walk must make this result unstorable.
    // The shared walk gate keeps the walk from overlapping a stage, checkout
    // or commit whose invalidation has not run yet while still letting the
    // walks of one listing run in parallel (`run_write` / `git_sync` take the
    // exclusive side). Without it a walk could observe a half-applied write
    // and cache that transient answer.
    let _walk = worktree_cache::read_guard();
    let epoch = worktree_cache::epoch_for(path);
    let stamp = worktree_cache::Stamp::capture(repo);
    if let Some(dirty) = worktree_cache::lookup(path, &stamp) {
        return dirty;
    }
    #[cfg(test)]
    worktree_cache::note_scan(path);
    let dirty = has_changes(repo).unwrap_or(false);
    let common = dunce::canonicalize(repo.commondir()).unwrap_or_else(|_| repo.commondir().to_path_buf());
    let git_dir = dunce::canonicalize(repo.path()).unwrap_or_else(|_| repo.path().to_path_buf());
    worktree_cache::store(path, &common, &git_dir, stamp, dirty, epoch);
    dirty
}

/// Branch shorthand and short HEAD id of a worktree repository. An unborn
/// branch still reports its symbolic name; a detached HEAD only the short id.
fn worktree_head(repo: &Repository) -> (Option<String>, String) {
    match repo.head() {
        Ok(head) if head.is_branch() => (
            head.shorthand().map(str::to_string),
            head.target().map(short_oid).unwrap_or_default(),
        ),
        Ok(head) => (None, head.target().map(short_oid).unwrap_or_default()),
        Err(_) => {
            let branch = repo
                .find_reference("HEAD")
                .ok()
                .and_then(|head| head.symbolic_target().map(str::to_string))
                .map(|target| {
                    target
                        .strip_prefix("refs/heads/")
                        .unwrap_or(&target)
                        .to_string()
                })
                .filter(|name| !name.is_empty());
            (branch, String::new())
        }
    }
}

pub(super) fn open_for_write(
    workspace_path: &str,
) -> Result<(Repository, PathBuf, String), String> {
    let (repo, workspace) = open_repo(workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    if !workspace.starts_with(&workdir) {
        return Err("The workspace is not inside its git repository".into());
    }
    let prefix = workspace_prefix(&workspace, &workdir);
    Ok((repo, workspace, prefix))
}

/// Path of the workspace relative to the repository workdir (forward slashes, no
/// leading/trailing slash). Empty when the workspace is the repository root.
pub(super) fn workspace_prefix(workspace: &Path, workdir: &Path) -> String {
    workspace
        .strip_prefix(workdir)
        .map(path_string)
        .unwrap_or_default()
        .trim_matches('/')
        .to_string()
}

/// Map a path relative to the workspace to a path relative to the workdir.
pub(super) fn repo_path(prefix: &str, rel_path: &str) -> String {
    let rel = rel_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string();
    if prefix.is_empty() {
        rel
    } else if rel.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix}/{rel}")
    }
}

/// Map a workdir-relative path back to a workspace-relative path, or nothing
/// when the path is outside the workspace.
pub(super) fn workspace_rel(prefix: &str, repo_relative: &str) -> Option<String> {
    if prefix.is_empty() {
        let rel = repo_relative.trim_start_matches('/');
        if rel.is_empty() {
            None
        } else {
            Some(rel.to_string())
        }
    } else {
        let prefix_slash = format!("{prefix}/");
        repo_relative
            .strip_prefix(&prefix_slash)
            .filter(|rest| !rest.is_empty())
            .map(|rest| rest.to_string())
    }
}

pub(super) fn abs_path(workspace: &Path, rel_path: &str) -> PathBuf {
    let mut path = workspace.to_path_buf();
    for segment in rel_path.split('/').filter(|segment| !segment.is_empty()) {
        path.push(segment);
    }
    path
}

/// Normalise one renderer path. The IPC contract says paths are workspace
/// relative; anything absolute, climbing (..) or inside .git is rejected
/// before the filesystem or the index is touched.
pub(super) fn clean_relative_path(raw: &str) -> Result<String, String> {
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

// ---------------------------------------------------------------------------
// Status and byte helpers
// ---------------------------------------------------------------------------

pub(super) fn status_options() -> StatusOptions {
    let mut options = StatusOptions::new();
    // Worktree rename detection stays off, as in `git status`: pairing deleted
    // tracked files with untracked ones hashed every untracked file on each
    // refresh, and the paired row hid the new path from the list.
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(false)
        .exclude_submodules(false)
        .renames_head_to_index(true)
        .renames_index_to_workdir(false)
        .update_index(false);
    options
}

/// True when the repository has any staged, unstaged or untracked change.
///
/// Only emptiness matters here, so untracked folders are not expanded and no
/// rename detection runs; the answer is the same as for `status_options`.
pub(super) fn has_changes(repo: &Repository) -> Result<bool, git2::Error> {
    let mut options = StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(false)
        .include_ignored(false)
        .exclude_submodules(false)
        .update_index(false);
    repo.statuses(Some(&mut options))
        .map(|statuses| !statuses.is_empty())
}

/// True when a branch switch could lose work: a staged or unstaged change to a
/// tracked file, or a conflict. Untracked files are left to the safe checkout,
/// which refuses only the ones the target branch would overwrite. A submodule
/// counts only when its recorded commit is staged; new commits or edits inside
/// it live in the submodule's own repository, which checkout does not touch.
pub(super) fn has_tracked_changes(repo: &Repository) -> Result<bool, git2::Error> {
    let mut options = StatusOptions::new();
    options
        .include_untracked(false)
        .include_ignored(false)
        .exclude_submodules(false)
        .update_index(false);
    let statuses = repo.statuses(Some(&mut options))?;
    if statuses.is_empty() {
        return Ok(false);
    }
    let submodules: Vec<PathBuf> = repo
        .submodules()
        .map(|list| list.iter().map(|module| module.path().to_path_buf()).collect())
        .unwrap_or_default();
    let staged = Status::INDEX_NEW
        | Status::INDEX_MODIFIED
        | Status::INDEX_DELETED
        | Status::INDEX_RENAMED
        | Status::INDEX_TYPECHANGE
        | Status::CONFLICTED;
    Ok(statuses.iter().any(|entry| {
        let status = entry.status();
        let is_submodule = entry
            .path()
            .map(|path| submodules.iter().any(|module| module == Path::new(path)))
            .unwrap_or(false);
        if is_submodule {
            status.intersects(staged)
        } else {
            !status.is_empty() && status != Status::WT_NEW && status != Status::IGNORED
        }
    }))
}

/// Workdir-relative path of a status entry as it exists now.
///
/// `StatusEntry::path_bytes` reports the old side of a rename, which listed a
/// staged rename under a path that is gone and made it impossible to act on.
pub(super) fn status_entry_path(entry: &git2::StatusEntry<'_>) -> String {
    let current = entry
        .index_to_workdir()
        .and_then(|delta| delta.new_file().path_bytes())
        .or_else(|| {
            entry
                .head_to_index()
                .and_then(|delta| delta.new_file().path_bytes())
        })
        .unwrap_or_else(|| entry.path_bytes());
    path_string(Path::new(&lossy(current)))
}

pub(super) fn index_status(status: Status) -> Option<&'static str> {
    if status.is_index_new() {
        Some("added")
    } else if status.is_index_modified() || status.is_index_typechange() {
        Some("modified")
    } else if status.is_index_deleted() {
        Some("deleted")
    } else if status.is_index_renamed() {
        Some("renamed")
    } else {
        None
    }
}

pub(super) fn worktree_status(status: Status) -> Option<&'static str> {
    if status.is_wt_new() {
        Some("untracked")
    } else if status.is_wt_modified() || status.is_wt_typechange() {
        Some("modified")
    } else if status.is_wt_deleted() {
        Some("deleted")
    } else if status.is_wt_renamed() {
        Some("renamed")
    } else {
        None
    }
}

pub(super) fn delta_status(delta: Delta) -> Option<&'static str> {
    match delta {
        Delta::Added => Some("added"),
        Delta::Deleted => Some("deleted"),
        Delta::Modified | Delta::Typechange => Some("modified"),
        Delta::Renamed | Delta::Copied => Some("renamed"),
        Delta::Untracked => Some("untracked"),
        Delta::Conflicted => Some("conflicted"),
        Delta::Unmodified | Delta::Ignored | Delta::Unreadable => None,
    }
}

pub(super) fn is_binary_bytes(bytes: &[u8]) -> bool {
    let probe = &bytes[..bytes.len().min(BINARY_PROBE)];
    probe.contains(&0u8)
}

fn capped(bytes: &[u8]) -> &[u8] {
    &bytes[..bytes.len().min(MAX_DIFF_BYTES)]
}

pub(super) fn text_side(bytes: &[u8]) -> String {
    lossy(capped(bytes))
}

// ---------------------------------------------------------------------------
// Commit plumbing shared by the history and diff commands
// ---------------------------------------------------------------------------

pub(super) fn resolve_commit<'a>(
    repo: &'a Repository,
    commit_id: &str,
) -> Result<git2::Commit<'a>, String> {
    let trimmed = commit_id.trim();
    if trimmed.is_empty() {
        return Err("No commit id was given".into());
    }
    let object = repo
        .revparse_single(trimmed)
        .map_err(|_| "This commit could not be found".to_string())?;
    object
        .peel_to_commit()
        .map_err(|_| "The object is not a commit".to_string())
}

fn blob_is_big(repo: &Repository, oid: Oid) -> bool {
    repo.odb()
        .and_then(|odb| odb.read_header(oid))
        .map(|(size, _)| size > BIG_FILE_THRESHOLD)
        .unwrap_or(false)
}

/// Blob bytes for one diff side, already capped to what a diff can show.
pub(super) fn read_commit_blob(repo: &Repository, oid: Oid) -> Option<Vec<u8>> {
    if oid.is_zero() {
        return None;
    }
    if blob_is_big(repo, oid) {
        // A lone NUL byte makes build_diff report the side as binary.
        return Some(vec![0]);
    }
    repo.find_blob(oid)
        .ok()
        .map(|blob| capped(blob.content()).to_vec())
}

pub(super) fn delta_paths(delta: &git2::DiffDelta<'_>) -> (String, Option<String>) {
    let new_path = delta.new_file().path().map(path_string).unwrap_or_default();
    let old_path = delta.old_file().path().map(path_string);
    let path = if new_path.is_empty() {
        old_path.clone().unwrap_or_default()
    } else {
        new_path
    };
    (path, old_path)
}

pub(super) fn delta_is_binary(repo: &Repository, delta: &git2::DiffDelta<'_>) -> bool {
    if delta.new_file().is_binary() || delta.old_file().is_binary() {
        return true;
    }
    if delta.new_file().mode() == git2::FileMode::Commit
        || delta.old_file().mode() == git2::FileMode::Commit
    {
        return false;
    }
    let candidates = [delta.new_file().id(), delta.old_file().id()];
    for oid in candidates {
        if oid.is_zero() {
            continue;
        }
        if blob_is_big(repo, oid) {
            return true;
        }
        if let Ok(blob) = repo.find_blob(oid) {
            if is_binary_bytes(blob.content()) {
                return true;
            }
        }
    }
    false
}

/// Content type of the image types the image diff shows, by extension.
pub(super) fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    use crate::git::{git_info_sync, git_status_sync};

    #[test]
    fn handles_non_utf8_bytes_without_panicking() {
        assert_eq!(lossy(&[b'a', 0xff, b'b', 0]), "a\u{fffd}b");
        assert_eq!(text_side(&[b'x', 0]), "x");

        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "plain.txt", "ok\n");
        stage(&repo, "plain.txt");
        stage_commit(&repo, "first");

        // macOS filesystems only allow valid UTF-8 names, so exercise the raw
        // byte path on other Unix systems and always verify the fallback logic.
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt;
            let mut name_bytes = b"weird-".to_vec();
            name_bytes.push(0xff);
            name_bytes.extend_from_slice(b".txt");
            let path = repo.workdir().unwrap().join(OsString::from_vec(name_bytes));
            fs::write(&path, "binary name\n").unwrap();
        }

        let entries = git_status_sync(temp.display()).expect("status");
        assert!(entries.iter().all(|entry| entry.status != "conflicted"));
        assert!(git_info_sync(temp.display()).expect("info").is_some());
    }
}
