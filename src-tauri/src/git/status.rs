//! Repository info, working-tree status and the HEAD text of one file.

use git2::{BranchType, DiffOptions, ObjectType, Oid, Patch, Repository, Statuses};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

use super::repo::{
    abs_path, canonical_workdir, clean_relative_path, has_changes, index_status, is_binary_bytes,
    open_repo, path_string, read_commit_blob, repo_path, short_oid, status_entry_path,
    status_options, text_side, workspace_prefix, workspace_rel, worktree_status,
};
use super::{GitInfo, GitStatusEntry};

/// Upper bound for the number of status entries returned in one call.
const MAX_STATUS_ENTRIES: usize = 4096;

/// Line counts read both sides of every changed row, and a refresh follows
/// every filesystem batch. Measured (release build): 300 changed files in a
/// 9k-file repository add ~26 ms to a ~70 ms status walk, 100 rows of this
/// repository (larger rewrites) ~12 ms to a ~10 ms walk; `git diff --numstat` over 3000 changed files
/// takes ~0.45 s. Longer lists, files over the per-file cap and whatever
/// is left once the byte budget of one refresh is spent go without counts.
const LINE_STATS_MAX_ENTRIES: usize = 300;
const LINE_STATS_MAX_FILE_BYTES: u64 = 256 * 1024;
const LINE_STATS_MAX_TOTAL_BYTES: u64 = 8 * 1024 * 1024;

#[tauri::command]
pub async fn git_info(workspace_path: String) -> Result<Option<GitInfo>, String> {
    crate::blocking::run(move || git_info_sync(workspace_path)).await
}

pub(crate) fn git_info_sync(workspace_path: String) -> Result<Option<GitInfo>, String> {
    let (repo, _workspace) = match open_repo(&workspace_path) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    // git_status runs the full listing beside this call; the cheaper check
    // keeps a refresh from scanning every untracked file twice.
    let dirty = has_changes(&repo).unwrap_or(false);
    read_info(&repo, dirty).map(Some)
}

/// Branch, upstream and remote of an open repository. `dirty` comes from the
/// caller, which knows whether a status walk already answered it.
fn read_info(repo: &Repository, dirty: bool) -> Result<GitInfo, String> {
    let workdir = canonical_workdir(repo)?;

    let head_reference = repo.head().ok();
    let mut branch = String::new();
    let mut branch_name: Option<String> = None;
    let mut head = String::new();
    let mut head_short = String::new();

    if let Some(reference) = &head_reference {
        if reference.is_branch() {
            if let Some(name) = reference.shorthand() {
                branch = name.to_string();
                branch_name = Some(name.to_string());
            }
        } else if let Some(target) = reference.target() {
            branch = short_oid(target);
        }
    } else if let Ok(reference) = repo.find_reference("HEAD") {
        if let Some(symbolic) = reference.symbolic_target() {
            branch = symbolic
                .strip_prefix("refs/heads/")
                .unwrap_or(symbolic)
                .to_string();
        }
    }

    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut upstream: Option<String> = None;
    let mut head_oid: Option<Oid> = None;

    if let Some(reference) = &head_reference {
        if let Some(target) = reference.target() {
            head_oid = Some(target);
            head = target.to_string();
            head_short = short_oid(target);
        }
    }

    if let (Some(name), Some(local_oid)) = (branch_name.as_deref(), head_oid) {
        if let Ok(local_branch) = repo.find_branch(name, BranchType::Local) {
            if let Ok(upstream_branch) = local_branch.upstream() {
                if let Some(name) = upstream_branch.get().shorthand() {
                    upstream = Some(name.to_string());
                }
                if let Some(upstream_oid) = upstream_branch.get().target() {
                    if let Ok((a, b)) = repo.graph_ahead_behind(local_oid, upstream_oid) {
                        ahead = a.min(u32::MAX as usize) as u32;
                        behind = b.min(u32::MAX as usize) as u32;
                    }
                }
            }
        }
    }

    let mut remote: Option<String> = None;
    if upstream.is_some() {
        // Remote names may contain '/', so read the branch's configured remote
        // instead of splitting the upstream shorthand at the first slash.
        let remote_name = branch_name
            .as_deref()
            .and_then(|name| {
                repo.branch_upstream_remote(&format!("refs/heads/{name}"))
                    .ok()
            })
            .and_then(|buf| buf.as_str().map(str::to_string));
        if let Some(handle) = remote_name.and_then(|name| repo.find_remote(&name).ok()) {
            remote = handle.url().map(str::to_string);
        }
    }
    if remote.is_none() {
        if let Ok(names) = repo.remotes() {
            if let Some(first) = names.iter().flatten().next() {
                if let Ok(handle) = repo.find_remote(first) {
                    if let Some(url) = handle.url() {
                        remote = Some(url.to_string());
                    }
                }
            }
        }
    }

    let root = path_string(&workdir);

    Ok(GitInfo {
        root,
        branch,
        upstream,
        ahead,
        behind,
        dirty,
        head,
        head_short,
        remote,
    })
}

#[tauri::command]
pub async fn git_status(workspace_path: String) -> Result<Vec<GitStatusEntry>, String> {
    crate::blocking::run(move || git_status_sync(workspace_path)).await
}

pub(crate) fn git_status_sync(workspace_path: String) -> Result<Vec<GitStatusEntry>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let statuses = full_statuses(&repo)?;
    status_entries(&repo, &workspace, &statuses)
}

fn full_statuses(repo: &Repository) -> Result<Statuses<'_>, String> {
    repo.statuses(Some(&mut status_options()))
        .map_err(|e| format!("Cannot read the git status ({e})"))
}

/// The Changes rows of one status walk: scoped to the workspace folder,
/// capped and sorted.
///
/// Exactly what `git status` reports: the workspace ignore patterns are for
/// the explorer and search, not here. Git already leaves .gitignore alone, and
/// a tracked file is never ignored by git, so filtering by those patterns hid
/// tracked changes under folders such as build/ that the command line showed.
fn status_entries(
    repo: &Repository,
    workspace: &Path,
    statuses: &Statuses<'_>,
) -> Result<Vec<GitStatusEntry>, String> {
    let workdir = canonical_workdir(repo)?;
    let prefix = workspace_prefix(workspace, &workdir);

    let mut entries: Vec<GitStatusEntry> = Vec::new();
    // One per row of `entries`, in the same order (None: no counts).
    let mut sources: Vec<Option<LineSource>> = Vec::new();
    for entry in statuses.iter() {
        if entries.len() >= MAX_STATUS_ENTRIES {
            break;
        }
        let repo_relative = status_entry_path(&entry);
        if repo_relative.is_empty() || repo_relative.ends_with('/') {
            // Directories are represented by the files they contain.
            continue;
        }
        if repo_relative.starts_with(".git/") || repo_relative == ".git" {
            continue;
        }
        let rel_path = match workspace_rel(&prefix, &repo_relative) {
            Some(rel) => rel,
            None => continue,
        };
        let path = path_string(&abs_path(workspace, &rel_path));
        let status = entry.status();

        if status.is_conflicted() {
            entries.push(GitStatusEntry {
                path,
                rel_path,
                status: "conflicted".into(),
                staged: false,
                additions: None,
                deletions: None,
            });
            sources.push(None);
            continue;
        }

        if let Some(kind) = index_status(status) {
            entries.push(GitStatusEntry {
                path: path.clone(),
                rel_path: rel_path.clone(),
                status: kind.into(),
                staged: true,
                additions: None,
                deletions: None,
            });
            sources.push(
                entry
                    .head_to_index()
                    .map(|delta| LineSource::Blobs(delta.old_file().id(), delta.new_file().id())),
            );
        }
        if let Some(kind) = worktree_status(status) {
            entries.push(GitStatusEntry {
                path,
                rel_path,
                status: kind.into(),
                staged: false,
                additions: None,
                deletions: None,
            });
            sources.push(entry.index_to_workdir().map(|delta| {
                LineSource::Worktree(delta.old_file().id(), workdir.join(&repo_relative))
            }));
        }
    }

    if entries.len() <= LINE_STATS_MAX_ENTRIES {
        // Counts are a nicety: a side that cannot be read leaves them out.
        let mut budget = LINE_STATS_MAX_TOTAL_BYTES;
        for (entry, source) in entries.iter_mut().zip(&sources) {
            let counts = source
                .as_ref()
                .and_then(|source| line_counts(repo, source, &mut budget));
            if let Some((added, removed)) = counts {
                entry.additions = Some(added);
                entry.deletions = Some(removed);
            }
        }
    }

    // Lower-case once per entry instead of twice per comparison.
    entries.sort_by_cached_key(|entry| {
        (
            entry.rel_path.to_lowercase(),
            entry.rel_path.clone(),
            entry.staged,
        )
    });
    Ok(entries)
}

/// Where the two sides of one row come from, for its line counts.
enum LineSource {
    /// HEAD..index: both blobs are in the object database (zero id: absent).
    Blobs(Oid, Oid),
    /// index..worktree: the index blob (zero id for untracked) and the file.
    Worktree(Oid, PathBuf),
}

/// Lines added / removed between the two sides, or None for binary, large,
/// symlinked or unreadable content.
///
/// Built from the blob ids the status walk already resolved, so only changed
/// files are read; a second tree-to-index / index-to-worktree diff walked
/// the whole index again and tripled the cost of a refresh (100 rows on this
/// repository: +35 ms over an 11 ms walk, release build).
fn line_counts(repo: &Repository, source: &LineSource, budget: &mut u64) -> Option<(u32, u32)> {
    let (old, new) = match source {
        LineSource::Blobs(old, new) => (
            text_blob(repo, *old, budget)?,
            text_blob(repo, *new, budget)?,
        ),
        LineSource::Worktree(old, path) => {
            let old = text_blob(repo, *old, budget)?;
            let new = match fs::symlink_metadata(path) {
                Ok(meta) if meta.is_file() => {
                    take_budget(meta.len(), budget)?;
                    fs::read(path).ok()?
                }
                Ok(_) => return None,
                // A deleted file: every line of the index side is removed.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(_) => return None,
            };
            if is_binary_bytes(&new) {
                return None;
            }
            (old, new)
        }
    };
    let mut options = DiffOptions::new();
    // Counts do not depend on context lines; skipping them is cheaper.
    options.context_lines(0);
    let patch = Patch::from_buffers(&old, None, &new, None, Some(&mut options)).ok()?;
    if patch.delta().flags().is_binary() {
        return None;
    }
    let (_, added, removed) = patch.line_stats().ok()?;
    Some((added as u32, removed as u32))
}

/// Content of a text blob (empty for the zero id of an absent side), or None
/// for binary, large or missing blobs.
fn text_blob(repo: &Repository, id: Oid, budget: &mut u64) -> Option<Vec<u8>> {
    if id.is_zero() {
        return Some(Vec::new());
    }
    let blob = repo.find_blob(id).ok()?;
    take_budget(blob.size() as u64, budget)?;
    (!blob.is_binary()).then(|| blob.content().to_vec())
}

/// Charges one file against the per-file cap and the refresh's byte budget.
fn take_budget(size: u64, budget: &mut u64) -> Option<()> {
    if size > LINE_STATS_MAX_FILE_BYTES || size > *budget {
        return None;
    }
    *budget -= size;
    Some(())
}

/// `git_info` and `git_status` of one root in a single answer.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitSnapshot {
    pub info: GitInfo,
    pub status: Vec<GitStatusEntry>,
}

/// What a Git refresh needs, from one repository open and one status walk.
///
/// Opening the repository is cheap (well under a millisecond: libgit2 reads
/// packfile indexes lazily); the status walk dominates, since it stats every
/// tracked file and lists untracked folders. Calling git_info and git_status
/// separately walked the tree twice (has_changes plus the full listing). Here
/// the full listing also answers `dirty`. None when the folder is not in a
/// repository, like git_info.
#[tauri::command]
pub async fn git_status_and_info(
    workspace_path: String,
) -> Result<Option<GitSnapshot>, String> {
    crate::blocking::run(move || git_status_and_info_sync(workspace_path)).await
}

pub(crate) fn git_status_and_info_sync(workspace_path: String) -> Result<Option<GitSnapshot>, String> {
    let (repo, workspace) = match open_repo(&workspace_path) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    let statuses = full_statuses(&repo)?;
    // Repository-wide, like has_changes: the raw walk is not scoped to the
    // workspace folder and differs from has_changes only in expanding untracked
    // folders and pairing renames, neither of which changes whether it is
    // empty. Both now read the same unfiltered walk, so `dirty` and the rows
    // always agree.
    let dirty = !statuses.is_empty();
    let info = read_info(&repo, dirty)?;
    let status = status_entries(&repo, &workspace, &statuses)?;
    Ok(Some(GitSnapshot { info, status }))
}

/// HEAD version of one file, the baseline of the editor's live Git gutter.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitHeadText {
    /// Full id of the HEAD commit the text was read from; empty for an unborn
    /// HEAD. A commit's tree never changes, so the renderer may cache the text
    /// under this id.
    pub head: String,
    /// "text", "absent" (not in HEAD: a new or untracked file), "binary"
    /// (also blobs above git's big-file threshold) or "submodule".
    pub state: String,
    /// The HEAD text for "text", capped like a diff side; empty otherwise.
    pub text: String,
}

/// The HEAD side of git_worktree_diff without the worktree side: the gutter
/// diffs against the live editor document, so reading and shipping the file
/// from disk again was wasted.
#[tauri::command]
pub async fn git_head_text(
    workspace_path: String,
    rel_path: String,
) -> Result<GitHeadText, String> {
    crate::blocking::run(move || git_head_text_sync(workspace_path, rel_path)).await
}

pub(crate) fn git_head_text_sync(
    workspace_path: String,
    rel_path: String,
) -> Result<GitHeadText, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let rel_path = clean_relative_path(&rel_path)?;
    let repo_relative = repo_path(&prefix, &rel_path);
    if repo_relative.is_empty() {
        return Err("No file path was given".into());
    }
    let answer = |head: String, state: &str, text: String| GitHeadText {
        head,
        state: state.into(),
        text,
    };
    let Some(commit) = repo.head().ok().and_then(|head| head.peel_to_commit().ok()) else {
        return Ok(answer(String::new(), "absent", String::new()));
    };
    let head = commit.id().to_string();
    let tree = commit
        .tree()
        .map_err(|_| "Cannot read the HEAD tree".to_string())?;
    let Ok(entry) = tree.get_path(Path::new(&repo_relative)) else {
        return Ok(answer(head, "absent", String::new()));
    };
    match entry.kind() {
        Some(ObjectType::Blob) => {}
        Some(ObjectType::Commit) => return Ok(answer(head, "submodule", String::new())),
        // A folder in HEAD where the worktree now has a file.
        _ => return Ok(answer(head, "absent", String::new())),
    }
    let bytes = read_commit_blob(&repo, entry.id())
        .ok_or_else(|| "Cannot read the file in HEAD".to_string())?;
    if is_binary_bytes(&bytes) {
        return Ok(answer(head, "binary", String::new()));
    }
    Ok(answer(head, "text", text_side(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::*;

    use crate::git::{git_commit_detail_sync, git_log_sync, git_worktree_diff_sync};
    use std::fs;
    use std::path::Path;

    #[test]
    fn info_on_empty_repository() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let info = git_info_sync(temp.display())
            .expect("git info")
            .expect("repo info");
        assert_eq!(info.branch, "main");
        assert_eq!(info.head, "");
        assert_eq!(info.ahead, 0);
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "hello\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        let info = git_info_sync(temp.display())
            .expect("git info")
            .expect("repo info");
        assert_eq!(info.branch, "main");
        assert_eq!(info.head.len(), 40);
        assert_eq!(info.head_short.len(), 7);
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "hello world\n");
        let info = git_info_sync(temp.display())
            .expect("git info")
            .expect("repo info");
        assert!(info.dirty);
    }

    #[test]
    fn info_reports_upstream_ahead_and_behind() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        let base = repo.head().unwrap().target().unwrap();
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track origin")
            .expect("remote ref");
        {
            let mut branch = repo.find_branch("main", BranchType::Local).expect("branch");
            branch.set_upstream(Some("origin/main")).expect("upstream");
        }
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "ahead");

        let info = git_info_sync(temp.display()).expect("info").expect("repo");
        assert_eq!(info.upstream.as_deref(), Some("origin/main"));
        assert_eq!(info.ahead, 1);
        assert_eq!(info.behind, 0);
        assert_eq!(info.remote.as_deref(), Some("https://example.com/lume.git"));
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "three\n");
        let info = git_info_sync(temp.display()).expect("info").expect("repo");
        assert!(info.dirty);
    }

    #[test]
    fn status_maps_changes_staged_and_untracked() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, ".gitignore", "*.log\n");
        write_file(&repo, "tracked.txt", "one\n");
        write_file(&repo, "deleted.txt", "bye\n");
        stage(&repo, ".gitignore");
        stage(&repo, "tracked.txt");
        stage(&repo, "deleted.txt");
        stage_commit(&repo, "initial");

        write_file(&repo, "tracked.txt", "two\n");
        fs::remove_file(repo.workdir().unwrap().join("deleted.txt")).unwrap();
        write_file(&repo, "fresh.txt", "new\n");
        write_file(&repo, "staged.txt", "staged\n");
        stage(&repo, "staged.txt");
        write_file(&repo, "ignored.log", "noise\n");

        let entries = git_status_sync(temp.display()).expect("status");
        let find = |rel: &str| {
            entries
                .iter()
                .find(|entry| entry.rel_path == rel)
                .unwrap_or_else(|| {
                    let seen: Vec<&str> = entries
                        .iter()
                        .map(|entry| entry.rel_path.as_str())
                        .collect();
                    panic!("missing status for {rel}: {seen:?}")
                })
        };
        assert_eq!(find("tracked.txt").status, "modified");
        assert!(!find("tracked.txt").staged);
        assert_eq!(find("deleted.txt").status, "deleted");
        assert!(!find("deleted.txt").staged);
        assert_eq!(find("fresh.txt").status, "untracked");
        assert!(!find("fresh.txt").staged);
        assert_eq!(find("staged.txt").status, "added");
        assert!(find("staged.txt").staged);
        // .gitignore still hides what git hides; nothing else is filtered.
        assert!(entries.iter().all(|entry| entry.rel_path != "ignored.log"));
        assert!(find("tracked.txt").path.ends_with("tracked.txt"));
    }

    #[test]
    fn status_is_scoped_to_a_nested_workspace() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "outside.txt", "outside\n");
        write_file(&repo, "nested/inside.txt", "inside\n");
        commit_all(&repo, "initial");

        write_file(&repo, "outside.txt", "changed outside\n");
        write_file(&repo, "nested/inside.txt", "changed inside\n");
        write_file(&repo, "nested/added.txt", "added\n");

        let nested = temp.path().join("nested");
        let entries =
            git_status_sync(nested.to_string_lossy().to_string()).expect("status");
        let rels: Vec<&str> = entries
            .iter()
            .map(|entry| entry.rel_path.as_str())
            .collect();
        assert!(rels.contains(&"inside.txt"));
        assert!(rels.contains(&"added.txt"));
        assert!(!rels.iter().any(|rel| rel.contains("outside")));
        assert!(entries
            .iter()
            .all(|entry| !entry.path.contains("nested/../")));

        let diff =
            git_worktree_diff_sync(nested.to_string_lossy().to_string(), "inside.txt".into())
                .expect("nested worktree diff");
        assert_eq!(diff.original, "inside\n");
        assert_eq!(diff.modified, "changed inside\n");
    }

    #[test]
    fn status_lists_renames_under_their_current_path() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "same content line\nmore lines here\n");
        write_file(&repo, "c.txt", "another file body\nwith text\n");
        commit_all(&repo, "initial");

        // Staged rename (git mv a.txt b.txt) and an unstaged move of c.txt.
        fs::rename(workdir.join("a.txt"), workdir.join("b.txt")).unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("a.txt")).unwrap();
        index.add_path(Path::new("b.txt")).unwrap();
        index.write().unwrap();
        fs::rename(workdir.join("c.txt"), workdir.join("d.txt")).unwrap();

        let entries = git_status_sync(temp.display()).expect("status");
        let rows: Vec<(&str, &str, bool)> = entries
            .iter()
            .map(|entry| (entry.rel_path.as_str(), entry.status.as_str(), entry.staged))
            .collect();
        // Like `git status`: the staged rename shows its new path, and the
        // unstaged move is a deletion plus an untracked file.
        assert_eq!(
            rows,
            vec![
                ("b.txt", "renamed", true),
                ("c.txt", "deleted", false),
                ("d.txt", "untracked", false),
            ]
        );
    }

    #[test]
    fn status_rows_carry_text_line_counts_of_their_side() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "nested/edit.txt", "one\ntwo\nthree\n");
        write_file(&repo, "nested/gone.txt", "a\nb\n");
        write_file(
            &repo,
            "nested/old.txt",
            "keep 1\nkeep 2\nkeep 3\nkeep 4\nkeep 5\n",
        );
        write_file(&repo, "outside.txt", "x\n");
        commit_all(&repo, "initial");

        // Staged: one line changed; then one more line added in the worktree.
        write_file(&repo, "nested/edit.txt", "one\nTWO\nthree\n");
        stage(&repo, "nested/edit.txt");
        write_file(&repo, "nested/edit.txt", "one\nTWO\nthree\nfour\n");
        fs::remove_file(workdir.join("nested/gone.txt")).unwrap();
        write_file(&repo, "nested/fresh.txt", "f1\nf2\n");
        fs::write(workdir.join("nested/blob.bin"), [0u8, 159, 146, 150, 0, 1]).unwrap();
        // Staged rename with one edited line counts the edit, not the file.
        fs::rename(
            workdir.join("nested/old.txt"),
            workdir.join("nested/new.txt"),
        )
        .unwrap();
        write_file(
            &repo,
            "nested/new.txt",
            "keep 1\nkeep 2\nkeep 3\nkeep 4\nkeep 5!\n",
        );
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("nested/old.txt")).unwrap();
        index.add_path(Path::new("nested/new.txt")).unwrap();
        index.write().unwrap();
        write_file(&repo, "outside.txt", "y\n");

        let nested = temp.path().join("nested");
        let entries =
            git_status_sync(nested.to_string_lossy().to_string()).expect("status");
        let counts = |rel: &str, staged: bool| {
            let entry = entries
                .iter()
                .find(|entry| entry.rel_path == rel && entry.staged == staged)
                .unwrap_or_else(|| panic!("missing {rel} staged={staged}"));
            entry.additions.zip(entry.deletions)
        };
        assert_eq!(counts("edit.txt", true), Some((1, 1)));
        assert_eq!(counts("edit.txt", false), Some((1, 0)));
        assert_eq!(counts("gone.txt", false), Some((0, 2)));
        assert_eq!(counts("fresh.txt", false), Some((2, 0)));
        assert_eq!(counts("new.txt", true), Some((1, 1)));
        assert_eq!(counts("blob.bin", false), None);
    }

    #[test]
    fn long_status_lists_skip_line_counts() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        for index in 0..=LINE_STATS_MAX_ENTRIES {
            write_file(&repo, &format!("f{index}.txt"), "line\n");
        }
        let entries = git_status_sync(temp.display()).expect("status");
        assert_eq!(entries.len(), LINE_STATS_MAX_ENTRIES + 1);
        assert!(entries
            .iter()
            .all(|entry| entry.additions.is_none() && entry.deletions.is_none()));
    }

    /// The Changes panel lists what `git status` lists. A tracked file is
    /// never ignored by git, so a modified file under a folder whose name is a
    /// workspace ignore pattern (build/ is one of the defaults) has to show up.
    #[test]
    fn tracked_changes_under_an_ignored_folder_are_reported() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "build/app.txt", "artifact\n");
        write_file(&repo, "dist/out.txt", "bundle\n");
        stage(&repo, "build/app.txt");
        stage(&repo, "dist/out.txt");
        stage_commit(&repo, "track the build output");

        write_file(&repo, "build/app.txt", "changed\n");
        write_file(&repo, "dist/out.txt", "staged\n");
        stage(&repo, "dist/out.txt");

        let entries = git_status_sync(temp.display()).expect("status");
        let find = |rel: &str| entries.iter().find(|entry| entry.rel_path == rel);
        let build = find("build/app.txt").expect("tracked change under build/ was hidden");
        assert_eq!(build.status, "modified");
        assert!(!build.staged);
        let dist = find("dist/out.txt").expect("staged change under dist/ was hidden");
        assert_eq!(dist.status, "modified");
        assert!(dist.staged);
    }

    /// Untracked output is reported too when git reports it: it is not
    /// .gitignore'd, so the command line lists it and the panel must agree.
    #[test]
    fn untracked_output_in_an_ignored_folder_follows_git() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "src/main.rs", "fn main() {}\n");
        stage(&repo, "src/main.rs");
        stage_commit(&repo, "initial");

        write_file(&repo, "build/out.txt", "artifact\n");
        let entries = git_status_sync(temp.display()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "build/out.txt" && entry.status == "untracked"));

        // Once the repository ignores the folder, git stops listing it and so
        // does the panel.
        write_file(&repo, ".gitignore", "build/\n");
        let entries = git_status_sync(temp.display()).expect("status");
        assert!(entries.iter().all(|entry| entry.rel_path != "build/out.txt"));
    }

    #[test]
    fn info_dirty_sees_untracked_folders_and_slashed_remote_names() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        let base = commit_all(&repo, "base");
        repo.remote("alpha", "https://example.com/alpha.git")
            .unwrap();
        repo.remote("team/fork", "https://example.com/fork.git")
            .unwrap();
        repo.reference("refs/remotes/team/fork/main", base, true, "track")
            .unwrap();
        {
            let mut branch = repo.find_branch("main", BranchType::Local).unwrap();
            branch.set_upstream(Some("team/fork/main")).unwrap();
        }
        let info = git_info_sync(temp.display()).expect("info").expect("repo");
        assert_eq!(info.upstream.as_deref(), Some("team/fork/main"));
        assert_eq!(info.remote.as_deref(), Some("https://example.com/fork.git"));
        assert!(!info.dirty);

        write_file(&repo, "new/deep/file.txt", "untracked\n");
        let info = git_info_sync(temp.display()).expect("info").expect("repo");
        assert!(info.dirty, "an untracked folder makes the tree dirty");
    }

    fn json(value: &impl Serialize) -> serde_json::Value {
        serde_json::to_value(value).expect("serialise")
    }

    /// The combined answer must be exactly what the two commands report.
    fn assert_snapshot_matches(workspace: &str) -> GitSnapshot {
        let snapshot = git_status_and_info_sync(workspace.to_string())
            .expect("snapshot")
            .expect("repository snapshot");
        let info = git_info_sync(workspace.to_string())
            .expect("info")
            .expect("repo");
        let status = git_status_sync(workspace.to_string()).expect("status");
        assert_eq!(json(&snapshot.info), json(&info));
        assert_eq!(json(&snapshot.status), json(&status));
        snapshot
    }

    #[test]
    fn snapshot_matches_info_and_status_through_a_change_cycle() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let root = temp.display();
        // Unborn HEAD with nothing in it.
        assert!(!assert_snapshot_matches(&root).info.dirty);

        write_file(&repo, ".gitignore", "target/\n");
        write_file(&repo, "a.txt", "one\n");
        write_file(&repo, "nested/b.txt", "two\n");
        commit_all(&repo, "initial");
        write_file(&repo, "target/out.bin", "ignored by git\n");
        let clean = assert_snapshot_matches(&root);
        assert!(!clean.info.dirty, "git-ignored output keeps the tree clean");
        assert!(clean.status.is_empty());

        write_file(&repo, "a.txt", "one changed\n");
        write_file(&repo, "new/deep/file.txt", "untracked folder\n");
        write_file(&repo, "staged.txt", "staged\n");
        stage(&repo, "staged.txt");
        let dirty = assert_snapshot_matches(&root);
        assert!(dirty.info.dirty);
        assert_eq!(dirty.status.len(), 3);

        // A nested workspace lists only its rows but reports the repository.
        write_file(&repo, "nested/b.txt", "two changed\n");
        let nested = temp.path().join("nested").to_string_lossy().to_string();
        let scoped = assert_snapshot_matches(&nested);
        let rels: Vec<&str> = scoped
            .status
            .iter()
            .map(|entry| entry.rel_path.as_str())
            .collect();
        assert_eq!(rels, vec!["b.txt"]);
    }

    #[test]
    fn snapshot_is_none_outside_a_repository() {
        let temp = TempDir::new();
        assert!(git_status_and_info_sync(temp.display())
            .expect("no error")
            .is_none());
    }

    #[test]
    fn head_text_follows_head_and_reports_each_state() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let root = temp.display();
        write_file(&repo, "a.txt", "draft\n");
        let unborn = git_head_text_sync(root.clone(), "a.txt".into()).expect("unborn");
        assert_eq!(
            (unborn.head.as_str(), unborn.state.as_str()),
            ("", "absent")
        );

        write_file(&repo, "logo.bin", "PNG\0\0data");
        write_file(&repo, "nested/c.txt", "nested head\n");
        let first = commit_all(&repo, "initial");
        write_file(&repo, "a.txt", "worktree edit\n");
        write_file(&repo, "fresh.txt", "untracked\n");

        let text = git_head_text_sync(root.clone(), "a.txt".into()).expect("text");
        assert_eq!(text.head, first.to_string());
        assert_eq!(text.state, "text");
        // The HEAD side only: the worktree edit is not part of the answer.
        assert_eq!(text.text, "draft\n");
        let fresh = git_head_text_sync(root.clone(), "fresh.txt".into()).expect("absent");
        assert_eq!((fresh.state.as_str(), fresh.text.as_str()), ("absent", ""));
        let binary = git_head_text_sync(root.clone(), "logo.bin".into()).expect("binary");
        assert_eq!(
            (binary.state.as_str(), binary.text.as_str()),
            ("binary", "")
        );
        let nested = temp.path().join("nested").to_string_lossy().to_string();
        let scoped = git_head_text_sync(nested, "c.txt".into()).expect("nested");
        assert_eq!(scoped.text, "nested head\n");
        assert!(git_head_text_sync(root.clone(), "../outside.txt".into()).is_err());

        // A commit moves HEAD, and with it the id the renderer caches under.
        stage(&repo, "a.txt");
        let second = stage_commit(&repo, "second");
        let moved = git_head_text_sync(root, "a.txt".into()).expect("moved");
        assert_eq!(moved.head, second.to_string());
        assert_ne!(moved.head, text.head);
        assert_eq!(moved.text, "worktree edit\n");
    }

    #[test]
    fn friendly_errors_for_missing_repository_and_commit() {
        let temp = TempDir::new();
        assert!(git_info_sync(temp.display()).expect("no panic").is_none());
        assert!(git_status_sync(temp.display()).is_err());

        let repo = init_repo(&temp);
        let _ = repo;
        assert!(git_commit_detail_sync(temp.display(), "bad".into()).is_err());
        let log = git_log_sync(temp.display(), None, None).expect("empty log");
        assert!(log.is_empty());
    }
}
