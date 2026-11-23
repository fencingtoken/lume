use git2::{
    BranchType, Delta, DiffFindOptions, DiffOptions, Oid, Patch, Repository, Sort, Status,
    StatusOptions,
};
use globset::{Glob, GlobSet, GlobSetBuilder};
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Hard cap for one side of a text diff (1.5 MiB). Larger blobs are truncated.
const MAX_DIFF_BYTES: usize = 1_572_864;
/// Bytes inspected when deciding whether a blob is binary.
const BINARY_PROBE: usize = 8 * 1024;
/// Upper bound for the number of status entries returned in one call.
const MAX_STATUS_ENTRIES: usize = 4096;
const DEFAULT_LOG_LIMIT: usize = 100;
const DEFAULT_FILE_HISTORY_LIMIT: usize = 50;
const MAX_LIMIT: usize = 500;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub root: String,
    pub branch: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub dirty: bool,
    pub head: String,
    pub head_short: String,
    pub remote: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusEntry {
    pub path: String,
    pub rel_path: String,
    pub status: String,
    pub staged: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub body: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub parents: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitDetail {
    pub commit: GitCommit,
    pub files: Vec<GitCommitFile>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub original: String,
    pub modified: String,
    pub binary: bool,
    pub status: String,
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).replace('\0', "")
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn short_oid(oid: Oid) -> String {
    let full = oid.to_string();
    full.chars().take(7).collect()
}

fn confirm_dir(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("No workspace path was given".into());
    }
    let canonical = fs::canonicalize(trimmed)
        .map_err(|_| "The workspace folder cannot be opened".to_string())?;
    if !canonical.is_dir() {
        return Err("The workspace path is not a folder".into());
    }
    crate::scope::require(&canonical)?;
    Ok(canonical)
}

fn open_repo(workspace_path: &str) -> Result<(Repository, PathBuf), String> {
    let workspace = confirm_dir(workspace_path)?;
    let repo = Repository::discover(&workspace)
        .map_err(|_| "This folder is not inside a git repository".to_string())?;
    Ok((repo, workspace))
}

fn canonical_workdir(repo: &Repository) -> Result<PathBuf, String> {
    let workdir = repo
        .workdir()
        .ok_or_else(|| "This repository has no working tree".to_string())?;
    Ok(fs::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf()))
}

/// Path of the workspace relative to the repository workdir (forward slashes, no
/// leading/trailing slash). Empty when the workspace is the repository root.
fn workspace_prefix(workspace: &Path, workdir: &Path) -> String {
    workspace
        .strip_prefix(workdir)
        .map(path_string)
        .unwrap_or_default()
        .trim_matches('/')
        .to_string()
}

/// Map a path relative to the workspace to a path relative to the workdir.
fn repo_path(prefix: &str, rel_path: &str) -> String {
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
fn workspace_rel(prefix: &str, repo_relative: &str) -> Option<String> {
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

fn abs_path(workspace: &Path, rel_path: &str) -> PathBuf {
    let mut path = workspace.to_path_buf();
    for segment in rel_path.split('/').filter(|segment| !segment.is_empty()) {
        path.push(segment);
    }
    path
}

fn build_globs(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        let p = pattern.trim();
        if p.is_empty() {
            continue;
        }
        let candidates: [String; 2] = if p.contains('*') || p.contains('?') {
            [p.to_string(), p.to_string()]
        } else {
            [format!("**/{p}"), format!("**/{p}/**")]
        };
        for candidate in candidates {
            if let Ok(glob) = Glob::new(&candidate) {
                builder.add(glob);
            }
        }
    }
    builder
        .build()
        .unwrap_or_else(|_| GlobSetBuilder::new().build().unwrap())
}

fn is_ignored(globs: &GlobSet, abs: &Path, rel: &str) -> bool {
    if globs.is_empty() {
        return false;
    }
    globs.is_match(abs) || globs.is_match(rel)
}

fn status_options() -> StatusOptions {
    let mut options = StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(false)
        .exclude_submodules(false)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true)
        .update_index(false);
    options
}

fn index_status(status: Status) -> Option<&'static str> {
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

fn worktree_status(status: Status) -> Option<&'static str> {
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

fn delta_status(delta: Delta) -> Option<&'static str> {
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

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let probe = &bytes[..bytes.len().min(BINARY_PROBE)];
    probe.contains(&0u8)
}

fn capped(bytes: &[u8]) -> &[u8] {
    &bytes[..bytes.len().min(MAX_DIFF_BYTES)]
}

fn text_side(bytes: &[u8]) -> String {
    lossy(capped(bytes))
}

// ---------------------------------------------------------------------------
// Commits
// ---------------------------------------------------------------------------

fn commit_to_commit(commit: &git2::Commit<'_>) -> GitCommit {
    let author = commit.author();
    let summary = commit.summary_bytes().map(lossy).unwrap_or_default();
    let body = commit.body_bytes().map(lossy).unwrap_or_default();
    GitCommit {
        id: commit.id().to_string(),
        short_id: short_oid(commit.id()),
        summary,
        body,
        author: lossy(author.name_bytes()),
        email: lossy(author.email_bytes()),
        time: commit.time().seconds().saturating_mul(1000),
        parents: commit.parent_ids().map(|oid| oid.to_string()).collect(),
    }
}

fn commit_touches_path(
    repo: &Repository,
    commit: &git2::Commit<'_>,
    repo_relative: &str,
) -> Result<bool, String> {
    let new_tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let old_tree = commit
        .parent(0)
        .ok()
        .and_then(|parent| parent.tree().ok());
    let mut options = DiffOptions::new();
    options
        .pathspec(repo_relative)
        .include_typechange(true)
        .ignore_submodules(true);
    let diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot inspect the commit diff ({e})"))?;
    Ok(diff.deltas().len() > 0)
}

fn walk_history(
    repo: &Repository,
    prefix: &str,
    rel_path: Option<&str>,
    limit: usize,
) -> Result<Vec<GitCommit>, String> {
    let max = limit.clamp(1, MAX_LIMIT);
    let mut revwalk = repo
        .revwalk()
        .map_err(|e| format!("Cannot walk the commit history ({e})"))?;
    revwalk
        .set_sorting(Sort::TIME)
        .map_err(|e| format!("Cannot sort the commit history ({e})"))?;
    if revwalk.push_head().is_err() {
        // Unborn HEAD (empty repository) or a missing reference: there is no
        // history to walk, which is a perfectly normal state.
        return Ok(Vec::new());
    }

    let pathspec = rel_path.map(|rel| repo_path(prefix, rel));
    let mut commits: Vec<GitCommit> = Vec::new();
    for oid in revwalk {
        if commits.len() >= max {
            break;
        }
        let oid = match oid {
            Ok(oid) => oid,
            Err(_) => continue,
        };
        let commit = match repo.find_commit(oid) {
            Ok(commit) => commit,
            Err(_) => continue,
        };
        if let Some(spec) = pathspec.as_deref() {
            match commit_touches_path(repo, &commit, spec) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => continue,
            }
        }
        commits.push(commit_to_commit(&commit));
    }
    Ok(commits)
}

fn resolve_commit<'a>(repo: &'a Repository, commit_id: &str) -> Result<git2::Commit<'a>, String> {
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

fn read_commit_blob(repo: &Repository, oid: Oid) -> Option<Vec<u8>> {
    if oid.is_zero() {
        return None;
    }
    repo.find_blob(oid)
        .ok()
        .map(|blob| blob.content().to_vec())
}

fn delta_paths(delta: &git2::DiffDelta<'_>) -> (String, Option<String>) {
    let new_path = delta.new_file().path().map(path_string).unwrap_or_default();
    let old_path = delta.old_file().path().map(path_string);
    let path = if new_path.is_empty() {
        old_path.clone().unwrap_or_default()
    } else {
        new_path
    };
    (path, old_path)
}

fn delta_is_binary(repo: &Repository, delta: &git2::DiffDelta<'_>) -> bool {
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
        if let Ok(blob) = repo.find_blob(oid) {
            if is_binary_bytes(blob.content()) {
                return true;
            }
        }
    }
    false
}

fn commit_detail(repo: &Repository, commit: &git2::Commit<'_>) -> Result<GitCommitDetail, String> {
    let new_tree = commit
        .tree()
        .map_err(|_| "Cannot read the commit tree".to_string())?;
    let old_tree = commit
        .parent(0)
        .ok()
        .and_then(|parent| parent.tree().ok());
    let mut options = DiffOptions::new();
    options
        .include_typechange(true)
        .include_unmodified(false)
        .ignore_submodules(false)
        .context_lines(0);
    let mut diff = repo
        .diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(&mut options))
        .map_err(|e| format!("Cannot compute the commit diff ({e})"))?;
    let mut find_options = DiffFindOptions::new();
    find_options.renames(true).copies(true).rename_limit(200);
    let _ = diff.find_similar(Some(&mut find_options));

    let mut files: Vec<GitCommitFile> = Vec::new();
    let count = diff.deltas().len();
    for index in 0..count {
        let delta = match diff.get_delta(index) {
            Some(delta) => delta,
            None => continue,
        };
        let status = match delta_status(delta.status()) {
            Some(status) => status,
            None => continue,
        };
        let (path, old_path) = delta_paths(&delta);
        if path.is_empty() {
            continue;
        }
        let mut additions = 0u32;
        let mut deletions = 0u32;
        let binary = delta_is_binary(repo, &delta);
        if !binary {
            if let Ok(Some(patch)) = Patch::from_diff(&diff, index) {
                if let Ok((_, added, removed)) = patch.line_stats() {
                    additions = added as u32;
                    deletions = removed as u32;
                }
            }
        }
        let old_path = match (delta.status(), old_path) {
            (Delta::Renamed, Some(old)) if old != path => Some(old),
            (Delta::Copied, Some(old)) if old != path => Some(old),
            _ => None,
        };
        files.push(GitCommitFile {
            path,
            old_path,
            status: status.to_string(),
            additions,
            deletions,
            binary,
        });
    }

    Ok(GitCommitDetail {
        commit: commit_to_commit(commit),
        files,
    })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn git_info(workspace_path: String) -> Result<Option<GitInfo>, String> {
    let (repo, _workspace) = match open_repo(&workspace_path) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    let workdir = canonical_workdir(&repo)?;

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
    if let Some(upstream_name) = upstream.as_deref() {
        if let Some((remote_name, _)) = upstream_name.split_once('/') {
            if let Ok(handle) = repo.find_remote(remote_name) {
                if let Some(url) = handle.url() {
                    remote = Some(url.to_string());
                }
            }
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

    let dirty = match repo.statuses(Some(&mut status_options())) {
        Ok(statuses) => !statuses.is_empty(),
        Err(_) => false,
    };

    let root = path_string(&workdir);

    Ok(Some(GitInfo {
        root,
        branch,
        upstream,
        ahead,
        behind,
        dirty,
        head,
        head_short,
        remote,
    }))
}

#[tauri::command]
pub fn git_status(workspace_path: String, ignore: Vec<String>) -> Result<Vec<GitStatusEntry>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let globs = build_globs(&ignore);

    let statuses = repo
        .statuses(Some(&mut status_options()))
        .map_err(|e| format!("Cannot read the git status ({e})"))?;

    let mut entries: Vec<GitStatusEntry> = Vec::new();
    for entry in statuses.iter() {
        if entries.len() >= MAX_STATUS_ENTRIES {
            break;
        }
        let repo_relative = path_string(Path::new(&lossy(entry.path_bytes())));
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
        let absolute = abs_path(&workspace, &rel_path);
        if is_ignored(&globs, &absolute, &rel_path) {
            continue;
        }
        let path = path_string(&absolute);
        let status = entry.status();

        if status.is_conflicted() {
            entries.push(GitStatusEntry {
                path,
                rel_path,
                status: "conflicted".into(),
                staged: false,
            });
            continue;
        }

        if let Some(kind) = index_status(status) {
            entries.push(GitStatusEntry {
                path: path.clone(),
                rel_path: rel_path.clone(),
                status: kind.into(),
                staged: true,
            });
        }
        if let Some(kind) = worktree_status(status) {
            entries.push(GitStatusEntry {
                path,
                rel_path,
                status: kind.into(),
                staged: false,
            });
        }
    }

    entries.sort_by(|a, b| {
        a.rel_path
            .to_lowercase()
            .cmp(&b.rel_path.to_lowercase())
            .then_with(|| a.rel_path.cmp(&b.rel_path))
            .then_with(|| a.staged.cmp(&b.staged))
    });
    Ok(entries)
}

#[tauri::command]
pub fn git_log(
    workspace_path: String,
    rel_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    walk_history(
        &repo,
        &prefix,
        rel_path.as_deref().filter(|value| !value.trim().is_empty()),
        limit.unwrap_or(DEFAULT_LOG_LIMIT),
    )
}

#[tauri::command]
pub fn git_commit_detail(workspace_path: String, commit_id: String) -> Result<GitCommitDetail, String> {
    let (repo, _workspace) = open_repo(&workspace_path)?;
    let commit = resolve_commit(&repo, &commit_id)?;
    commit_detail(&repo, &commit)
}

#[tauri::command]
pub fn git_worktree_diff(workspace_path: String, rel_path: String) -> Result<GitDiff, String> {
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
            return Ok(build_diff(path_string(&absolute), None, None, None, "modified"));
        }
        return Err("This file does not exist in the working tree or in HEAD".into());
    }

    let status = worktree_status_for(&repo, &repo_relative, old_bytes.is_some(), new_bytes.is_some());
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
pub fn git_commit_diff(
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
    let old_tree = commit
        .parent(0)
        .ok()
        .and_then(|parent| parent.tree().ok());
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
        let status = delta_status(delta.status()).unwrap_or("modified").to_string();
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

#[tauri::command]
pub fn git_file_history(
    workspace_path: String,
    rel_path: String,
    limit: Option<usize>,
) -> Result<Vec<GitCommit>, String> {
    let (repo, workspace) = open_repo(&workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    let prefix = workspace_prefix(&workspace, &workdir);
    let rel = rel_path.trim();
    if rel.is_empty() {
        return Err("No file path was given".into());
    }
    walk_history(
        &repo,
        &prefix,
        Some(rel),
        limit.unwrap_or(DEFAULT_FILE_HISTORY_LIMIT),
    )
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use git2::{Repository, RepositoryInitOptions, Signature, Time};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new() -> TempDir {
            let unique = format!(
                "lume-git-test-{}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            );
            let path = std::env::temp_dir().join(unique);
            fs::create_dir_all(&path).expect("create temp dir");
            crate::scope::register(&path);
            TempDir { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn display(&self) -> String {
            self.path.to_string_lossy().to_string()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn init_repo(temp: &TempDir) -> Repository {
        let mut options = RepositoryInitOptions::new();
        options.initial_head("main");
        Repository::init_opts(temp.path(), &mut options).expect("init repo")
    }

    fn signature_at(seconds: i64) -> Signature<'static> {
        Signature::new("Test Author", "test@example.com", &Time::new(seconds, 0))
            .expect("signature")
    }

    fn next_commit_time(repo: &Repository) -> i64 {
        repo.head()
            .ok()
            .and_then(|head| head.peel_to_commit().ok())
            .map(|commit| commit.time().seconds() + 60)
            .unwrap_or(1_700_000_000)
    }

    fn commit_all(repo: &Repository, message: &str) -> Oid {
        let mut index = repo.index().expect("index");
        index
            .add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None)
            .expect("stage");
        index.write().expect("write index");
        commit_index(repo, &mut index, message)
    }

    fn stage(repo: &Repository, rel: &str) {
        let mut index = repo.index().expect("index");
        index.add_path(Path::new(rel)).expect("stage");
        index.write().expect("write index");
    }

    fn stage_commit(repo: &Repository, message: &str) -> Oid {
        let mut index = repo.index().expect("index");
        index.write().expect("write index");
        commit_index(repo, &mut index, message)
    }

    fn commit_index(repo: &Repository, index: &mut git2::Index, message: &str) -> Oid {
        let tree_id = index.write_tree().expect("write tree");
        let tree = repo.find_tree(tree_id).expect("find tree");
        let sig = signature_at(next_commit_time(repo));
        let parent = repo
            .head()
            .ok()
            .and_then(|head| head.target())
            .map(|oid| repo.find_commit(oid).expect("parent"));
        let parent_refs: Vec<&git2::Commit> = parent.iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, message, &tree, &parent_refs)
            .expect("commit")
    }

    fn write_file(repo: &Repository, rel: &str, content: &str) {
        let path = repo.workdir().expect("workdir").join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("mkdir");
        }
        fs::write(path, content).expect("write file");
    }

    fn write_bytes(repo: &Repository, rel: &str, content: &[u8]) {
        let path = repo.workdir().expect("workdir").join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("mkdir");
        }
        fs::write(path, content).expect("write file");
    }

    #[test]
    fn info_on_empty_repository() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let info = git_info(temp.display()).expect("git info").expect("repo info");
        assert_eq!(info.branch, "main");
        assert_eq!(info.head, "");
        assert_eq!(info.ahead, 0);
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "hello\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "initial");
        let info = git_info(temp.display()).expect("git info").expect("repo info");
        assert_eq!(info.branch, "main");
        assert_eq!(info.head.len(), 40);
        assert_eq!(info.head_short.len(), 7);
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "hello world\n");
        let info = git_info(temp.display()).expect("git info").expect("repo info");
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

        let info = git_info(temp.display()).expect("info").expect("repo");
        assert_eq!(info.upstream.as_deref(), Some("origin/main"));
        assert_eq!(info.ahead, 1);
        assert_eq!(info.behind, 0);
        assert_eq!(info.remote.as_deref(), Some("https://example.com/lume.git"));
        assert!(!info.dirty);

        write_file(&repo, "a.txt", "three\n");
        let info = git_info(temp.display()).expect("info").expect("repo");
        assert!(info.dirty);
    }

    #[test]
    fn status_maps_changes_staged_untracked_and_ignored() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "tracked.txt", "one\n");
        write_file(&repo, "deleted.txt", "bye\n");
        stage(&repo, "tracked.txt");
        stage(&repo, "deleted.txt");
        stage_commit(&repo, "initial");

        write_file(&repo, "tracked.txt", "two\n");
        fs::remove_file(repo.workdir().unwrap().join("deleted.txt")).unwrap();
        write_file(&repo, "fresh.txt", "new\n");
        write_file(&repo, "staged.txt", "staged\n");
        stage(&repo, "staged.txt");
        write_file(&repo, "ignored.log", "noise\n");

        let entries = git_status(temp.display(), vec!["*.log".into()]).expect("status");
        let find = |rel: &str| {
            entries.iter().find(|entry| entry.rel_path == rel).unwrap_or_else(|| {
                let seen: Vec<&str> = entries.iter().map(|entry| entry.rel_path.as_str()).collect();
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
        let entries = git_status(nested.to_string_lossy().to_string(), Vec::new()).expect("status");
        let rels: Vec<&str> = entries.iter().map(|entry| entry.rel_path.as_str()).collect();
        assert!(rels.contains(&"inside.txt"));
        assert!(rels.contains(&"added.txt"));
        assert!(!rels.iter().any(|rel| rel.contains("outside")));
        assert!(entries
            .iter()
            .all(|entry| !entry.path.contains("nested/../")));

        let diff = git_worktree_diff(
            nested.to_string_lossy().to_string(),
            "inside.txt".into(),
        )
        .expect("nested worktree diff");
        assert_eq!(diff.original, "inside\n");
        assert_eq!(diff.modified, "changed inside\n");
    }

    #[test]
    fn log_commit_detail_and_rename() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "docs/readme.md", "line one\nline two\n");
        stage(&repo, "docs/readme.md");
        stage_commit(&repo, "feat: initial docs");

        write_file(&repo, "docs/readme.md", "line one\nline two\nline three\n");
        stage(&repo, "docs/readme.md");
        stage_commit(&repo, "docs: extend readme");

        fs::rename(
            repo.workdir().unwrap().join("docs/readme.md"),
            repo.workdir().unwrap().join("docs/guide.md"),
        )
        .unwrap();
        let mut index = repo.index().unwrap();
        index.remove_path(Path::new("docs/readme.md")).unwrap();
        index.add_path(Path::new("docs/guide.md")).unwrap();
        index.write().unwrap();
        stage_commit(&repo, "docs: rename readme");

        let log = git_log(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 3);
        assert_eq!(log[0].summary, "docs: rename readme");
        assert_eq!(log[0].author, "Test Author");
        assert_eq!(log[0].email, "test@example.com");
        assert_eq!(log[0].short_id.len(), 7);
        assert!(log[0].time > 1_600_000_000_000);
        assert_eq!(log[2].parents.len(), 0);
        assert_eq!(log[1].parents.len(), 1);

        let scoped = git_log(temp.display(), Some("docs/readme.md".into()), None).expect("log path");
        assert_eq!(scoped.len(), 3);

        let limited = git_log(temp.display(), None, Some(2)).expect("log limit");
        assert_eq!(limited.len(), 2);

        let head = log[0].id.clone();
        let detail = git_commit_detail(temp.display(), head).expect("detail");
        assert_eq!(detail.commit.id, log[0].id);
        let renamed = detail
            .files
            .iter()
            .find(|file| file.status == "renamed")
            .expect("renamed file");
        assert_eq!(renamed.path, "docs/guide.md");
        assert_eq!(renamed.old_path.as_deref(), Some("docs/readme.md"));

        let detail2 = git_commit_detail(temp.display(), log[1].id.clone()).expect("detail 2");
        let modified = detail2
            .files
            .iter()
            .find(|file| file.path == "docs/readme.md")
            .expect("modified file");
        assert_eq!(modified.status, "modified");
        assert_eq!(modified.additions, 1);
        assert_eq!(modified.deletions, 0);
        assert!(!modified.binary);

        let diff = git_commit_diff(temp.display(), log[1].id.clone(), "docs/readme.md".into())
            .expect("commit diff");
        assert_eq!(diff.original, "line one\nline two\n");
        assert_eq!(diff.modified, "line one\nline two\nline three\n");
        assert_eq!(diff.status, "modified");
    }

    #[test]
    fn worktree_diff_handles_modified_added_deleted_and_binary() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "src/app.ts", "const a = 1;\n");
        write_file(&repo, "src/gone.ts", "export {};\n");
        write_bytes(&repo, "assets/logo.png", &[0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
        stage(&repo, "src/app.ts");
        stage(&repo, "src/gone.ts");
        stage(&repo, "assets/logo.png");
        stage_commit(&repo, "initial");

        write_file(&repo, "src/app.ts", "const a = 2;\n");
        fs::remove_file(repo.workdir().unwrap().join("src/gone.ts")).unwrap();
        write_file(&repo, "src/new.ts", "export const fresh = true;\n");
        write_bytes(&repo, "assets/logo.png", &[0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);

        let modified =
            git_worktree_diff(temp.display(), "src/app.ts".into()).expect("modified diff");
        assert_eq!(modified.original, "const a = 1;\n");
        assert_eq!(modified.modified, "const a = 2;\n");
        assert!(!modified.binary);
        assert_eq!(modified.status, "modified");

        let added = git_worktree_diff(temp.display(), "src/new.ts".into()).expect("added diff");
        assert_eq!(added.original, "");
        assert_eq!(added.modified, "export const fresh = true;\n");
        assert_eq!(added.status, "untracked");

        let deleted = git_worktree_diff(temp.display(), "src/gone.ts".into()).expect("deleted diff");
        assert_eq!(deleted.original, "export {};\n");
        assert_eq!(deleted.modified, "");
        assert_eq!(deleted.status, "deleted");

        let binary = git_worktree_diff(temp.display(), "assets/logo.png".into()).expect("binary");
        assert!(binary.binary);
        assert_eq!(binary.original, "");
        assert_eq!(binary.modified, "");

        assert!(git_worktree_diff(temp.display(), "src/missing.ts".into()).is_err());
    }

    #[test]
    fn file_history_is_filtered_and_capped() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        write_file(&repo, "b.txt", "one\n");
        stage(&repo, "a.txt");
        stage(&repo, "b.txt");
        stage_commit(&repo, "first");

        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "second");

        write_file(&repo, "b.txt", "two\n");
        stage(&repo, "b.txt");
        stage_commit(&repo, "third");

        let history = git_file_history(temp.display(), "a.txt".into(), Some(10)).expect("history");
        let summaries: Vec<&str> = history.iter().map(|commit| commit.summary.as_str()).collect();
        assert_eq!(summaries, vec!["second", "first"]);

        let capped = git_file_history(temp.display(), "a.txt".into(), Some(1)).expect("capped");
        assert_eq!(capped.len(), 1);
    }

    #[test]
    fn friendly_errors_for_missing_repository_and_commit() {
        let temp = TempDir::new();
        assert!(git_info(temp.display()).expect("no panic").is_none());
        assert!(git_status(temp.display(), Vec::new()).is_err());

        let repo = init_repo(&temp);
        let _ = repo;
        assert!(git_commit_detail(temp.display(), "bad".into()).is_err());
        let log = git_log(temp.display(), None, None).expect("empty log");
        assert!(log.is_empty());
    }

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

        let entries = git_status(temp.display(), Vec::new()).expect("status");
        assert!(entries.iter().all(|entry| entry.status != "conflicted"));
        assert!(git_info(temp.display()).expect("info").is_some());
    }
}