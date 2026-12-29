//! Read-only comparison of two revisions ("feature ↔ main"), or of one
//! revision against the working tree.
//!
//! Two modes, the same as git's own two- and three-dot diffs:
//! - "mergeBase" (default, \`git diff base...head\`): the old side is the merge
//!   base of base and head, so the list shows what head did since it forked;
//! - "direct" (\`git diff base head\`): the two trees as they are.
//!
//! The head may also be the working tree (\`WORKTREE_REV\`): the new side is the
//! files on disk plus the index, untracked files included. Nothing here writes
//! to the repository. Errors are "GIT_*: detail" like the write commands.

use git2::{Delta, DiffFindOptions, DiffOptions, Oid, Patch, Repository, Tree};
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::Path;

use super::blob::{blob_image_url, worktree_image_url};
use super::repo::{
    abs_path, canonical_workdir, clean_relative_path, delta_is_binary, delta_paths, delta_status,
    is_binary_bytes, open_repo, path_string, read_commit_blob, short_oid, text_side, MAX_DIFF_BYTES,
};
use super::{GitCommitFile, GitDiff};
use crate::text_stats::line_stats;

/// Head value that stands for the working tree (":" never appears in a ref name).
pub(crate) const WORKTREE_REV: &str = ":worktree";
/// Files listed for one comparison; the rest is counted and reported as truncated.
const MAX_RANGE_FILES: usize = 3_000;
/// Rename detection budget, the same as the commit view.
const RENAME_LIMIT: usize = 200;
/// ahead/behind walks stop counting here (a fork years old is still "10000+").
const MAX_AHEAD_BEHIND: usize = 10_000;

const E_REPO: &str = "GIT_REPO";
const E_REV: &str = "GIT_REV";
const E_NO_BASE: &str = "GIT_NO_BASE";
const E_RANGE: &str = "GIT_RANGE";
const E_PATH: &str = "GIT_PATH";

fn coded(code: &str, detail: impl std::fmt::Display) -> String {
    format!("{code}: {detail}")
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitRangeEnd {
    /// The revision as asked for (branch name, sha or WORKTREE_REV).
    pub rev: String,
    /// Full commit id; empty for the working tree.
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub worktree: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitRangeDiff {
    pub base: GitRangeEnd,
    pub head: GitRangeEnd,
    /// "mergeBase" or "direct".
    pub mode: String,
    /// Full id of the merge base the old side came from (mergeBase mode).
    pub merge_base: Option<String>,
    /// Commits on head that base does not have, and the other way round.
    pub ahead: u32,
    pub behind: u32,
    /// Repository-relative paths, at most MAX_RANGE_FILES.
    pub files: Vec<GitCommitFile>,
    pub total_files: u32,
    pub additions: u32,
    pub deletions: u32,
    pub truncated: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Mode {
    MergeBase,
    Direct,
}

fn parse_mode(mode: Option<&str>) -> Result<Mode, String> {
    match mode.map(str::trim).unwrap_or("") {
        "" | "mergeBase" => Ok(Mode::MergeBase),
        "direct" => Ok(Mode::Direct),
        other => Err(coded(E_RANGE, format!("Unknown comparison mode {other}"))),
    }
}

impl Mode {
    fn as_str(self) -> &'static str {
        match self {
            Mode::MergeBase => "mergeBase",
            Mode::Direct => "direct",
        }
    }
}

/// A branch name or commit id from the renderer. Range syntax, options and
/// path forms are refused before rev-parse sees them.
fn clean_rev(raw: &str) -> Result<String, String> {
    let rev = raw.trim();
    if rev.is_empty() {
        return Err(coded(E_REV, "No revision was given"));
    }
    if rev.len() > 256 || rev.starts_with('-') || rev.contains("..") || rev.contains(':') {
        return Err(coded(E_REV, rev));
    }
    Ok(rev.to_string())
}

fn resolve<'r>(repo: &'r Repository, rev: &str) -> Result<git2::Commit<'r>, String> {
    let object = repo.revparse_single(rev).map_err(|_| coded(E_REV, rev))?;
    object.peel_to_commit().map_err(|_| coded(E_REV, rev))
}

fn commit_end(rev: &str, commit: &git2::Commit<'_>) -> GitRangeEnd {
    GitRangeEnd {
        rev: rev.to_string(),
        id: commit.id().to_string(),
        short_id: short_oid(commit.id()),
        summary: commit.summary().unwrap_or("").to_string(),
        worktree: false,
    }
}

/// Both sides of one comparison, resolved.
struct Sides<'r> {
    base: GitRangeEnd,
    head: GitRangeEnd,
    mode: Mode,
    /// Tree of the old side (base, or the merge base).
    old_tree: Tree<'r>,
    merge_base: Option<Oid>,
    /// None when the new side is the working tree.
    new_tree: Option<Tree<'r>>,
    ahead: u32,
    behind: u32,
}

fn capped_count(value: usize) -> u32 {
    value.min(MAX_AHEAD_BEHIND) as u32
}

fn resolve_sides<'r>(
    repo: &'r Repository,
    base: &str,
    head: &str,
    mode: Mode,
) -> Result<Sides<'r>, String> {
    let base_rev = clean_rev(base)?;
    let base_commit = resolve(repo, &base_rev)?;
    let worktree = head.trim() == WORKTREE_REV;
    // The working tree sits on HEAD: merge base and ahead/behind come from it.
    let (head_end, head_commit) = if worktree {
        let head_commit = repo
            .head()
            .ok()
            .and_then(|reference| reference.peel_to_commit().ok());
        let end = GitRangeEnd {
            rev: WORKTREE_REV.to_string(),
            id: String::new(),
            short_id: String::new(),
            summary: String::new(),
            worktree: true,
        };
        (end, head_commit)
    } else {
        let head_rev = clean_rev(head)?;
        let commit = resolve(repo, &head_rev)?;
        (commit_end(&head_rev, &commit), Some(commit))
    };

    let merge_base = match (mode, head_commit.as_ref()) {
        (Mode::MergeBase, Some(head_commit)) => Some(
            repo.merge_base(base_commit.id(), head_commit.id())
                .map_err(|_| coded(E_NO_BASE, format!("{base_rev} and {head} have no common ancestor")))?,
        ),
        // An unborn HEAD has nothing in common with anything.
        (Mode::MergeBase, None) => {
            return Err(coded(E_NO_BASE, format!("{base_rev} and {head} have no common ancestor")))
        }
        (Mode::Direct, _) => None,
    };
    let old_commit = match merge_base {
        Some(oid) => repo
            .find_commit(oid)
            .map_err(|e| coded(E_RANGE, format!("Cannot read the merge base ({e})")))?,
        None => base_commit.clone(),
    };
    let old_tree = old_commit
        .tree()
        .map_err(|e| coded(E_RANGE, format!("Cannot read the base tree ({e})")))?;
    let new_tree = if worktree {
        None
    } else {
        Some(
            head_commit
                .as_ref()
                .expect("a commit head")
                .tree()
                .map_err(|e| coded(E_RANGE, format!("Cannot read the head tree ({e})")))?,
        )
    };
    let (ahead, behind) = head_commit
        .as_ref()
        .and_then(|head_commit| repo.graph_ahead_behind(head_commit.id(), base_commit.id()).ok())
        .map(|(ahead, behind)| (capped_count(ahead), capped_count(behind)))
        .unwrap_or((0, 0));

    Ok(Sides {
        base: commit_end(&base_rev, &base_commit),
        head: head_end,
        mode,
        old_tree,
        merge_base,
        new_tree,
        ahead,
        behind,
    })
}

fn diff_options(limit_to: Option<&str>, worktree: bool) -> DiffOptions {
    let mut options = DiffOptions::new();
    options
        .include_typechange(true)
        .include_unmodified(false)
        .ignore_submodules(false)
        .context_lines(0);
    if worktree {
        options.include_untracked(true).recurse_untracked_dirs(true);
    }
    if let Some(path) = limit_to {
        // Literal match: the path is a file name, not a pattern.
        options.pathspec(path).disable_pathspec_match(true);
    }
    options
}

fn sides_diff<'r>(
    repo: &'r Repository,
    sides: &Sides<'r>,
    limit_to: Option<&str>,
) -> Result<git2::Diff<'r>, String> {
    let mut options = diff_options(limit_to, sides.new_tree.is_none());
    let diff = match &sides.new_tree {
        Some(new_tree) => {
            repo.diff_tree_to_tree(Some(&sides.old_tree), Some(new_tree), Some(&mut options))
        }
        None => repo.diff_tree_to_workdir_with_index(Some(&sides.old_tree), Some(&mut options)),
    };
    diff.map_err(|e| coded(E_RANGE, format!("Cannot compute the comparison ({e})")))
}

fn find_renames(diff: &mut git2::Diff<'_>) {
    let mut find_options = DiffFindOptions::new();
    find_options
        .renames(true)
        .copies(true)
        .rename_limit(RENAME_LIMIT);
    let _ = diff.find_similar(Some(&mut find_options));
}

/// Untracked files in a working-tree comparison read as "added".
fn range_status(delta: Delta) -> Option<&'static str> {
    match delta {
        Delta::Untracked => Some("added"),
        other => delta_status(other),
    }
}

#[tauri::command]
pub async fn git_diff_range(
    workspace_path: String,
    base: String,
    head: String,
    mode: Option<String>,
) -> Result<GitRangeDiff, String> {
    crate::blocking::run(move || git_diff_range_sync(workspace_path, base, head, mode)).await
}

pub(crate) fn git_diff_range_sync(
    workspace_path: String,
    base: String,
    head: String,
    mode: Option<String>,
) -> Result<GitRangeDiff, String> {
    let mode = parse_mode(mode.as_deref())?;
    let (repo, _workspace) = open_repo(&workspace_path).map_err(|e| coded(E_REPO, e))?;
    let sides = resolve_sides(&repo, &base, &head, mode)?;
    let mut diff = sides_diff(&repo, &sides, None)?;
    find_renames(&mut diff);

    let count = diff.deltas().len();
    let mut files: Vec<GitCommitFile> = Vec::new();
    let mut total_files = 0u32;
    let mut additions = 0u32;
    let mut deletions = 0u32;
    for index in 0..count {
        let Some(delta) = diff.get_delta(index) else {
            continue;
        };
        let Some(status) = range_status(delta.status()) else {
            continue;
        };
        let (path, old_path) = delta_paths(&delta);
        if path.is_empty() {
            continue;
        }
        total_files += 1;
        if files.len() >= MAX_RANGE_FILES {
            continue;
        }
        let binary = delta_is_binary(&repo, &delta);
        let (mut added, mut removed) = (0u32, 0u32);
        if !binary {
            if let Ok(Some(patch)) = Patch::from_diff(&diff, index) {
                if let Ok((_, plus, minus)) = patch.line_stats() {
                    added = plus as u32;
                    removed = minus as u32;
                }
            }
        }
        additions = additions.saturating_add(added);
        deletions = deletions.saturating_add(removed);
        let old_path = match delta.status() {
            Delta::Renamed | Delta::Copied => old_path.filter(|old| *old != path),
            _ => None,
        };
        files.push(GitCommitFile {
            path,
            old_path,
            status: status.to_string(),
            additions: added,
            deletions: removed,
            binary,
        });
    }

    Ok(GitRangeDiff {
        truncated: (total_files as usize) > files.len(),
        base: sides.base,
        head: sides.head,
        mode: sides.mode.as_str().to_string(),
        merge_base: sides.merge_base.map(|oid| oid.to_string()),
        ahead: sides.ahead,
        behind: sides.behind,
        files,
        total_files,
        additions,
        deletions,
    })
}
#[tauri::command]
pub async fn git_diff_range_file(
    workspace_path: String,
    base: String,
    head: String,
    mode: Option<String>,
    rel_path: String,
) -> Result<GitDiff, String> {
    crate::blocking::run(move || {
        git_diff_range_file_sync(workspace_path, base, head, mode, rel_path)
    })
    .await
}

/// One file of a comparison. \`rel_path\` is repository-relative, as listed by
/// git_diff_range; it gets the write commands' checks (no "..", no absolute
/// paths, nothing inside .git) because the working-tree side reads from disk.
pub(crate) fn git_diff_range_file_sync(
    workspace_path: String,
    base: String,
    head: String,
    mode: Option<String>,
    rel_path: String,
) -> Result<GitDiff, String> {
    let mode = parse_mode(mode.as_deref())?;
    let repo_relative = clean_relative_path(&rel_path).map_err(|e| coded(E_PATH, e))?;
    let (repo, workspace) = open_repo(&workspace_path).map_err(|e| coded(E_REPO, e))?;
    let workdir = canonical_workdir(&repo).map_err(|e| coded(E_REPO, e))?;
    let sides = resolve_sides(&repo, &base, &head, mode)?;

    // Status and rename source of this path. Only additions can be the new
    // end of a rename, so only they pay for whole-range rename detection.
    let mut change = path_change(&repo, &sides, &repo_relative, false)?;
    if matches!(change.as_ref().map(|c| c.status), Some("added") | Some("deleted")) {
        if let Some(full) = path_change(&repo, &sides, &repo_relative, true)? {
            change = Some(full);
        }
    }
    let (status, old_path) = match change {
        Some(change) => (change.status, change.old_path),
        None => ("modified", None),
    };

    let old_rel = old_path.as_deref().unwrap_or(&repo_relative);
    let old_oid = tree_blob_oid(&sides.old_tree, old_rel);
    let old_bytes = old_oid.and_then(|oid| read_commit_blob(&repo, oid));
    let full_path = path_string(&abs_path(&workdir, &repo_relative));
    let (new_bytes, modified_image) = match &sides.new_tree {
        Some(tree) => {
            let new_oid = tree_blob_oid(tree, &repo_relative);
            let bytes = new_oid.and_then(|oid| read_commit_blob(&repo, oid));
            (bytes, blob_image_url(&repo, &workspace, new_oid, &full_path))
        }
        None => {
            // worktree_bytes only answers for a file inside the workspace.
            let bytes = worktree_bytes(&workspace, &workdir, &repo_relative)?;
            let image = bytes
                .as_ref()
                .and_then(|_| worktree_image_url(&abs_path(&workdir, &repo_relative), &full_path));
            (bytes, image)
        }
    };
    if old_bytes.is_none() && new_bytes.is_none() && status == "modified" {
        return Err(coded(E_PATH, format!("{repo_relative} is not part of this comparison")));
    }

    let old = old_bytes.unwrap_or_default();
    let new = new_bytes.unwrap_or_default();
    let old_img_path = old_path.as_deref().unwrap_or(&full_path);
    let original_image = blob_image_url(&repo, &workspace, old_oid, old_img_path);
    let binary = is_binary_bytes(&old) || is_binary_bytes(&new);
    let original = if binary { String::new() } else { text_side(&old) };
    let modified = if binary { String::new() } else { text_side(&new) };
    let stats = if binary {
        crate::text_stats::LineStats::default()
    } else {
        line_stats(&original, &modified)
    };
    Ok(GitDiff {
        path: full_path,
        old_path,
        original,
        modified,
        binary,
        status: status.to_string(),
        additions: stats.additions,
        deletions: stats.deletions,
        original_image,
        modified_image,
    })
}

struct PathChange {
    status: &'static str,
    old_path: Option<String>,
}

fn path_change(
    repo: &Repository,
    sides: &Sides<'_>,
    repo_relative: &str,
    with_renames: bool,
) -> Result<Option<PathChange>, String> {
    let mut diff = sides_diff(repo, sides, if with_renames { None } else { Some(repo_relative) })?;
    if with_renames {
        find_renames(&mut diff);
    }
    for delta in diff.deltas() {
        let (new_path, old_path) = delta_paths(&delta);
        if new_path != repo_relative {
            continue;
        }
        let Some(status) = range_status(delta.status()) else {
            continue;
        };
        let old_path = match delta.status() {
            Delta::Renamed | Delta::Copied => old_path.filter(|old| *old != new_path),
            _ => None,
        };
        return Ok(Some(PathChange { status, old_path }));
    }
    Ok(None)
}

fn tree_blob_oid(tree: &Tree<'_>, repo_relative: &str) -> Option<Oid> {
    let entry = tree.get_path(Path::new(repo_relative)).ok()?;
    if entry.kind() != Some(git2::ObjectType::Blob) {
        return None;
    }
    Some(entry.id())
}

/// The working-tree side. Only files inside the opened workspace folder are
/// read (it is the registered scope); a symlink is its target path, and
/// anything that is not a regular file has no content.
fn worktree_bytes(
    workspace: &Path,
    workdir: &Path,
    repo_relative: &str,
) -> Result<Option<Vec<u8>>, String> {
    let absolute = abs_path(workdir, repo_relative);
    let parent_inside = absolute
        .parent()
        .and_then(|parent| dunce::canonicalize(parent).ok())
        .map(|parent| parent.starts_with(workspace))
        .unwrap_or(false);
    if !parent_inside {
        if absolute.parent().map(|parent| parent.exists()).unwrap_or(false) {
            return Err(coded(E_PATH, "The file is outside the workspace"));
        }
        // A deleted folder: the file is gone from the working tree.
        return Ok(None);
    }
    let Ok(metadata) = fs::symlink_metadata(&absolute) else {
        return Ok(None);
    };
    if metadata.file_type().is_symlink() {
        return Ok(fs::read_link(&absolute)
            .ok()
            .map(|target| path_string(&target).into_bytes()));
    }
    if !metadata.is_file() {
        return Ok(None);
    }
    let Ok(file) = fs::File::open(&absolute) else {
        return Ok(None);
    };
    let mut buffer = Vec::new();
    let _ = file.take(MAX_DIFF_BYTES as u64).read_to_end(&mut buffer);
    Ok(Some(buffer))
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    fn checkout_new_branch(repo: &Repository, name: &str) {
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        repo.branch(name, &head, false).unwrap();
        repo.set_head(&format!("refs/heads/{name}")).unwrap();
    }

    fn switch_to(repo: &Repository, name: &str) {
        repo.set_head(&format!("refs/heads/{name}")).unwrap();
        let mut options = git2::build::CheckoutBuilder::new();
        options.force();
        repo.checkout_head(Some(&mut options)).unwrap();
    }

    /// main: a.txt, gone.txt, old.md; feature forks, edits a.txt, deletes
    /// gone.txt, renames old.md and adds new.txt; main then adds main-only.txt.
    fn forked(temp: &TempDir) -> Repository {
        let repo = init_repo(temp);
        write_file(&repo, "a.txt", "one\n");
        write_file(&repo, "gone.txt", "bye\n");
        write_file(&repo, "old.md", "a long enough line\nto detect the rename\n");
        commit_all(&repo, "initial");
        checkout_new_branch(&repo, "feature");
        write_file(&repo, "a.txt", "one\ntwo\n");
        write_file(&repo, "new.txt", "fresh\n");
        let workdir = repo.workdir().unwrap().to_path_buf();
        fs::remove_file(workdir.join("gone.txt")).unwrap();
        fs::rename(workdir.join("old.md"), workdir.join("renamed.md")).unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("gone.txt")).unwrap();
        index.remove_path(Path::new("old.md")).unwrap();
        index.add_path(Path::new("renamed.md")).unwrap();
        index.add_path(Path::new("a.txt")).unwrap();
        index.add_path(Path::new("new.txt")).unwrap();
        index.write().unwrap();
        stage_commit(&repo, "feature work");
        switch_to(&repo, "main");
        write_file(&repo, "main-only.txt", "main\n");
        commit_all(&repo, "main moves on");
        repo
    }

    fn statuses(range: &GitRangeDiff) -> Vec<(String, String)> {
        let mut list: Vec<(String, String)> = range
            .files
            .iter()
            .map(|file| (file.path.clone(), file.status.clone()))
            .collect();
        list.sort();
        list
    }

    #[test]
    fn merge_base_mode_lists_only_what_head_did_since_the_fork() {
        let temp = TempDir::new();
        let _repo = forked(&temp);
        let range = git_diff_range_sync(temp.display(), "main".into(), "feature".into(), None)
            .expect("range");
        assert_eq!(range.mode, "mergeBase");
        assert!(range.merge_base.is_some());
        assert_eq!((range.ahead, range.behind), (1, 1));
        assert_eq!(
            statuses(&range),
            vec![
                ("a.txt".into(), "modified".into()),
                ("gone.txt".into(), "deleted".into()),
                ("new.txt".into(), "added".into()),
                ("renamed.md".into(), "renamed".into()),
            ]
        );
        let renamed = range.files.iter().find(|f| f.path == "renamed.md").unwrap();
        assert_eq!(renamed.old_path.as_deref(), Some("old.md"));
        let a = range.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!((a.additions, a.deletions), (1, 0));
        assert_eq!(range.total_files, 4);
        assert!(!range.truncated);
        assert_eq!(range.head.rev, "feature");
        assert_eq!(range.base.short_id.len(), 7);
    }

    #[test]
    fn direct_mode_compares_the_two_trees_as_they_are() {
        let temp = TempDir::new();
        let _repo = forked(&temp);
        let range = git_diff_range_sync(
            temp.display(),
            "main".into(),
            "feature".into(),
            Some("direct".into()),
        )
        .expect("range");
        assert!(range.merge_base.is_none());
        // main's own file now shows as removed on the feature side.
        assert!(statuses(&range).contains(&("main-only.txt".into(), "deleted".into())));
    }

    #[test]
    fn file_diff_returns_both_sides_including_renames() {
        let temp = TempDir::new();
        let _repo = forked(&temp);
        let diff = git_diff_range_file_sync(
            temp.display(),
            "main".into(),
            "feature".into(),
            None,
            "a.txt".into(),
        )
        .expect("a.txt");
        assert_eq!((diff.original.as_str(), diff.modified.as_str()), ("one\n", "one\ntwo\n"));
        assert_eq!((diff.additions, diff.deletions), (1, 0));
        assert_eq!(diff.status, "modified");
        let renamed = git_diff_range_file_sync(
            temp.display(),
            "main".into(),
            "feature".into(),
            None,
            "renamed.md".into(),
        )
        .expect("rename");
        assert_eq!(renamed.status, "renamed");
        assert_eq!(renamed.old_path.as_deref(), Some("old.md"));
        assert_eq!(renamed.original, renamed.modified);
        let deleted = git_diff_range_file_sync(
            temp.display(),
            "main".into(),
            "feature".into(),
            None,
            "gone.txt".into(),
        )
        .expect("deleted");
        assert_eq!((deleted.original.as_str(), deleted.modified.as_str()), ("bye\n", ""));
    }

    #[test]
    fn worktree_head_includes_uncommitted_and_untracked_files() {
        let temp = TempDir::new();
        let repo = forked(&temp);
        write_file(&repo, "a.txt", "one\nlocal\n");
        write_file(&repo, "scratch.txt", "draft\n");
        let range = git_diff_range_sync(
            temp.display(),
            "main".into(),
            WORKTREE_REV.into(),
            Some("direct".into()),
        )
        .expect("worktree range");
        assert!(range.head.worktree);
        let list = statuses(&range);
        assert!(list.contains(&("a.txt".into(), "modified".into())), "{list:?}");
        assert!(list.contains(&("scratch.txt".into(), "added".into())), "{list:?}");
        let diff = git_diff_range_file_sync(
            temp.display(),
            "main".into(),
            WORKTREE_REV.into(),
            Some("direct".into()),
            "scratch.txt".into(),
        )
        .expect("untracked side");
        assert_eq!(diff.modified, "draft\n");
    }

    #[test]
    fn bad_revisions_and_paths_are_refused_with_codes() {
        let temp = TempDir::new();
        let _repo = forked(&temp);
        let missing = git_diff_range_sync(temp.display(), "nope".into(), "feature".into(), None)
            .err()
            .expect("missing branch");
        assert!(missing.starts_with("GIT_REV: nope"), "{missing}");
        for rev in ["main..feature", "--output=x", "HEAD:a.txt", ""] {
            let error = git_diff_range_sync(temp.display(), rev.into(), "feature".into(), None)
                .err()
                .expect("refused");
            assert!(error.starts_with("GIT_REV"), "{rev}: {error}");
        }
        let mode = git_diff_range_sync(
            temp.display(),
            "main".into(),
            "feature".into(),
            Some("sideways".into()),
        )
        .err()
        .expect("mode");
        assert!(mode.starts_with("GIT_RANGE"), "{mode}");
        for path in ["../escape.txt", "/etc/passwd", ".git/config"] {
            let error = git_diff_range_file_sync(
                temp.display(),
                "main".into(),
                WORKTREE_REV.into(),
                None,
                path.into(),
            )
            .err()
            .expect("path refused");
            assert!(error.starts_with("GIT_PATH"), "{path}: {error}");
        }
    }

    #[test]
    fn unrelated_histories_report_no_merge_base() {
        let temp = TempDir::new();
        let repo = forked(&temp);
        // An orphan branch shares nothing with main.
        let sig = signature_at(next_commit_time(&repo));
        let mut builder = repo.treebuilder(None).unwrap();
        let blob = repo.blob(b"orphan\n").unwrap();
        builder.insert("orphan.txt", blob, 0o100644).unwrap();
        let tree = repo.find_tree(builder.write().unwrap()).unwrap();
        let orphan = repo.commit(None, &sig, &sig, "orphan", &tree, &[]).unwrap();
        repo.branch("orphan", &repo.find_commit(orphan).unwrap(), false).unwrap();
        let error = git_diff_range_sync(temp.display(), "main".into(), "orphan".into(), None)
            .err()
            .expect("no base");
        assert!(error.starts_with("GIT_NO_BASE"), "{error}");
        let direct = git_diff_range_sync(
            temp.display(),
            "main".into(),
            "orphan".into(),
            Some("direct".into()),
        )
        .expect("direct still works");
        assert!(statuses(&direct).contains(&("orphan.txt".into(), "added".into())));
    }
}
