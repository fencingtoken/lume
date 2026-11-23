use git2::{
    build::CheckoutBuilder, BranchType, Delta, DiffFindOptions, DiffOptions, ObjectType, Oid,
    Patch, Repository, Sort, Status, StatusOptions,
};
use globset::{Glob, GlobSet, GlobSetBuilder};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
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
/// Decorations rendered on one history row; keeps the chip row readable.
const MAX_REFS_PER_COMMIT: usize = 6;
/// Upper bound for the upstream reachability walk used to flag local-only commits.
const MAX_UPSTREAM_WALK: usize = 5_000;
/// Upper bound for the branch switcher list (local + remote refs).
const MAX_BRANCHES: usize = 200;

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

/// One branch row in the title-bar switcher.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    /// Short display name: `main` for local, `origin/main` for remote refs.
    pub name: String,
    /// Canonical ref name: `refs/heads/main` or `refs/remotes/origin/main`.
    pub full_name: String,
    pub is_remote: bool,
    pub is_current: bool,
    /// Upstream shorthand of a local branch (`origin/main`), when configured.
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Author time of the branch tip in milliseconds (0 for unreadable refs).
    pub last_commit_time: i64,
}

/// Result of git_branches.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitBranches {
    /// Canonical current branch from HEAD shorthand; None for a detached HEAD.
    pub current: Option<String>,
    /// Local branches by default, or local + remote when include_remote is set.
    pub branches: Vec<GitBranch>,
    /// Total number of remote branch refs (origin/HEAD aliases excluded).
    /// Always reported, even when remote rows were not requested, so the UI can
    /// show a "Remote branches (N)" affordance without loading them.
    pub remote_count: usize,
}

/// Result of git_checkout: the local branch that is now checked out.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckoutResult {
    pub branch: String,
}

/// A branch, remote branch or tag that points at a commit.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRef {
    /// Short display name: `main`, `origin/main` or `v1.2.0`.
    pub name: String,
    /// `"branch"`, `"remote"` or `"tag"`.
    pub kind: String,
    /// True when this reference is the current `HEAD` branch (or tag).
    pub is_head: bool,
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
    /// Decorations pointing at this commit, HEAD first, then local branch,
    /// remote branch and tag (capped).
    #[serde(default)]
    pub refs: Vec<GitCommitRef>,
    /// True when the commit is not reachable from the HEAD branch's upstream.
    /// Always false when the branch has no upstream configured.
    #[serde(default)]
    pub local_only: bool,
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

/// Map one full reference name to `(sort_rank, display_name, kind)`.
/// HEAD decorations sort first, then local branches, remotes and tags.
fn ref_decoration(full_name: &str) -> Option<(u8, String, &'static str)> {
    if let Some(name) = full_name.strip_prefix("refs/heads/") {
        return Some((1, name.to_string(), "branch"));
    }
    if let Some(name) = full_name.strip_prefix("refs/remotes/") {
        // `origin/HEAD` is a symbolic alias of another remote branch.
        if name.ends_with("/HEAD") {
            return None;
        }
        return Some((2, name.to_string(), "remote"));
    }
    full_name
        .strip_prefix("refs/tags/")
        .map(|name| (3, name.to_string(), "tag"))
}

/// Commit decorations shared by one history read: a ref map plus the set of
/// commits reachable from the HEAD branch upstream (when one exists).
#[derive(Default)]
struct CommitDecorations {
    refs: HashMap<Oid, Vec<GitCommitRef>>,
    upstream: Option<HashSet<Oid>>,
}

impl CommitDecorations {
    fn decorate(&self, commit: &mut GitCommit) {
        let Ok(oid) = commit.id.parse::<Oid>() else {
            return;
        };
        if let Some(refs) = self.refs.get(&oid) {
            commit.refs = refs.clone();
        }
        if let Some(upstream) = &self.upstream {
            commit.local_only = !upstream.contains(&oid);
        }
    }
}

/// Collect every branch / remote branch / tag and attach it to its commit OID.
fn collect_refs(repo: &Repository) -> HashMap<Oid, Vec<GitCommitRef>> {
    let head_name = repo
        .find_reference("HEAD")
        .ok()
        .and_then(|head| head.symbolic_target().map(str::to_string));
    // Keep the sort rank beside each ref so a commit with many decorations can
    // be ordered head → local branch → remote → tag before capping.
    let mut ranked: HashMap<Oid, Vec<(u8, GitCommitRef)>> = HashMap::new();
    if let Ok(references) = repo.references() {
        for reference in references.flatten() {
            let Some(full_name) = reference.name().map(str::to_string) else {
                continue;
            };
            let Some((rank, name, kind)) = ref_decoration(&full_name) else {
                continue;
            };
            // Annotated tags point at a tag object: peel to the commit it tags.
            let oid = match reference.peel_to_commit() {
                Ok(commit) => commit.id(),
                Err(_) => continue,
            };
            let is_head = head_name.as_deref() == Some(full_name.as_str());
            ranked.entry(oid).or_default().push((
                if is_head { 0 } else { rank },
                GitCommitRef {
                    name,
                    kind: kind.to_string(),
                    is_head,
                },
            ));
        }
    }

    let mut refs: HashMap<Oid, Vec<GitCommitRef>> = HashMap::new();
    for (oid, mut list) in ranked {
        list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
        let decorations: Vec<GitCommitRef> = list
            .into_iter()
            .take(MAX_REFS_PER_COMMIT)
            .map(|(_, decoration)| decoration)
            .collect();
        if !decorations.is_empty() {
            refs.insert(oid, decorations);
        }
    }
    refs
}

/// Commits reachable from the upstream of the current HEAD branch, capped so a
/// huge remote history cannot stall the log. `None` means the branch has no
/// upstream (or HEAD is detached), so nothing can be called local-only.
fn upstream_reachable(repo: &Repository) -> Option<HashSet<Oid>> {
    let head = repo.head().ok()?;
    if !head.is_branch() {
        return None;
    }
    let branch = repo
        .find_branch(head.shorthand()?, BranchType::Local)
        .ok()?;
    let upstream_oid = branch.upstream().ok()?.get().target()?;
    let mut revwalk = repo.revwalk().ok()?;
    revwalk.push(upstream_oid).ok()?;
    let mut reachable = HashSet::new();
    for oid in revwalk.take(MAX_UPSTREAM_WALK) {
        if let Ok(oid) = oid {
            reachable.insert(oid);
        }
    }
    Some(reachable)
}

fn collect_decorations(repo: &Repository) -> CommitDecorations {
    CommitDecorations {
        refs: collect_refs(repo),
        upstream: upstream_reachable(repo),
    }
}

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
        refs: Vec::new(),
        local_only: false,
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

    // Read decorations once per history walk; each commit then only copies its
    // own refs and local-only flag.
    let decorations = collect_decorations(repo);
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
        let mut decorated = commit_to_commit(&commit);
        decorations.decorate(&mut decorated);
        commits.push(decorated);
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

    let mut decorated = commit_to_commit(commit);
    collect_decorations(repo).decorate(&mut decorated);
    Ok(GitCommitDetail {
        commit: decorated,
        files,
    })
}

// ---------------------------------------------------------------------------
// Working tree mutations (stage / unstage / discard / commit)
// ---------------------------------------------------------------------------

/// Upper bound for one staged / discarded request. Keeps a runaway renderer
/// from handing the index thousands of paths in a single call.
const MAX_WRITE_PATHS: usize = 4096;
/// Commit messages are trimmed and capped; git itself has no hard limit.
const MAX_COMMIT_MESSAGE: usize = 10_000;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub id: String,
    pub short_id: String,
    pub summary: String,
}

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

fn open_for_write(workspace_path: &str) -> Result<(Repository, PathBuf, String), String> {
    let (repo, workspace) = open_repo(workspace_path)?;
    let workdir = canonical_workdir(&repo)?;
    if !workspace.starts_with(&workdir) {
        return Err("The workspace is not inside its git repository".into());
    }
    let prefix = workspace_prefix(&workspace, &workdir);
    Ok((repo, workspace, prefix))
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
    let canonical = fs::canonicalize(&existing)
        .map_err(|_| "This path cannot be resolved".to_string())?;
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
pub fn git_stage(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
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
pub fn git_unstage(workspace_path: String, paths: Vec<String>) -> Result<usize, String> {
    let (repo, workspace, prefix) = open_for_write(&workspace_path)?;
    let targets = resolve_write_targets(&workspace, &prefix, &paths)?;
    let index = repo
        .index()
        .map_err(|e| format!("Cannot open the git index ({e})"))?;
    let mut matched: Vec<String> = Vec::new();
    for entry in index.iter() {
        let repo_rel = path_string(Path::new(&lossy(&entry.path)));
        if targets.iter().any(|target| is_under(&target.repo_rel, &repo_rel)) {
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
pub fn git_discard(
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
        options
            .force()
            .remove_untracked(false)
            .update_index(false);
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
pub fn git_commit(workspace_path: String, message: String) -> Result<GitCommitResult, String> {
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

// ---------------------------------------------------------------------------
// Branches (list / checkout)
// ---------------------------------------------------------------------------

/// Read the branch list for the title-bar switcher.
///
/// Local refs/heads are always returned. Remote refs/remotes are only built
/// when include_remote is true (default false): a large repository can carry
/// thousands of remote refs and the popover only needs them after the user asks
/// for them. The cheap remote_count is computed in both cases by walking the
/// remote refs without peeking at each tip, so the UI can offer
/// "Remote branches (N)" lazily. Remote HEAD aliases are skipped in both cases.
#[tauri::command]
pub fn git_branches(
    workspace_path: String,
    include_remote: Option<bool>,
) -> Result<GitBranches, String> {
    let (repo, _workspace) = open_repo(&workspace_path)?;
    let current = current_branch(&repo);
    let include_remote = include_remote.unwrap_or(false);
    let mut branches: Vec<GitBranch> = Vec::new();

    if let Ok(local) = repo.branches(Some(BranchType::Local)) {
        for (branch, _) in local.flatten() {
            if let Some(entry) = branch_entry(&repo, &branch, false, current.as_deref()) {
                branches.push(entry);
            }
        }
    }

    // Count remote refs cheaply; only build GitBranch rows on demand.
    let mut remote_count = 0usize;
    if let Ok(remote) = repo.branches(Some(BranchType::Remote)) {
        for (branch, _) in remote.flatten() {
            let name = match branch.name().ok().flatten() {
                Some(name) => name.to_string(),
                None => continue,
            };
            // refs/remotes/origin/HEAD is a symbolic alias of another remote branch.
            if name.ends_with("/HEAD") {
                continue;
            }
            remote_count += 1;
            if include_remote {
                if let Some(entry) = branch_entry(&repo, &branch, true, current.as_deref()) {
                    branches.push(entry);
                }
            }
        }
    }

    // The current branch always leads; everything else is most-recent first so
    // the popover can show a useful Recent section without its own sort.
    branches.sort_by(|a, b| {
        b.is_current
            .cmp(&a.is_current)
            .then_with(|| b.last_commit_time.cmp(&a.last_commit_time))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.is_remote.cmp(&b.is_remote))
    });
    branches.truncate(MAX_BRANCHES);

    Ok(GitBranches {
        current,
        branches,
        remote_count,
    })
}

fn current_branch(repo: &Repository) -> Option<String> {
    repo.head()
        .ok()
        .filter(|head| head.is_branch())
        .and_then(|head| head.shorthand().map(str::to_string))
}

fn branch_entry(
    repo: &Repository,
    branch: &git2::Branch<'_>,
    is_remote: bool,
    current: Option<&str>,
) -> Option<GitBranch> {
    let name = branch.name().ok().flatten()?.to_string();
    // refs/remotes/origin/HEAD is a symbolic alias of another remote branch.
    if is_remote && name.ends_with("/HEAD") {
        return None;
    }
    let reference = branch.get();
    let full_name = reference.name()?.to_string();

    let mut is_current = false;
    let mut upstream = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    if is_remote {
        // A remote ref is never checked out directly; its local counterpart is.
    } else {
        is_current = current == Some(name.as_str());
        if let Ok(tracking) = branch.upstream() {
            upstream = tracking.get().shorthand().map(str::to_string);
            if let (Some(local_oid), Some(upstream_oid)) =
                (reference.target(), tracking.get().target())
            {
                if let Ok((a, b)) = repo.graph_ahead_behind(local_oid, upstream_oid) {
                    ahead = a.min(u32::MAX as usize) as u32;
                    behind = b.min(u32::MAX as usize) as u32;
                }
            }
        }
    }

    let last_commit_time = reference
        .peel_to_commit()
        .ok()
        .map(|commit| commit.time().seconds().saturating_mul(1000))
        .unwrap_or(0);

    Some(GitBranch {
        name,
        full_name,
        is_remote,
        is_current,
        upstream,
        ahead,
        behind,
        last_commit_time,
    })
}

/// Cheap dirty check shared by checkout: any status entry (staged, worktree or
/// untracked) means the working tree must not be switched under the user.
fn worktree_has_changes(repo: &Repository) -> Result<bool, String> {
    repo.statuses(Some(&mut status_options()))
        .map(|statuses| !statuses.is_empty())
        .map_err(|e| format!("Cannot read the git status ({e})"))
}

fn normalize_branch_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("No branch name was given".into());
    }
    if name.len() > 255 {
        return Err("The branch name is too long".into());
    }
    if name.starts_with('-')
        || name.contains("..")
        || name.contains('\\')
        || name.contains(char::is_whitespace)
        || name.contains('\0')
    {
        return Err("This is not a valid branch name".into());
    }
    if !git2::Reference::is_valid_name(&format!("refs/heads/{name}")) {
        return Err("This is not a valid branch name".into());
    }
    Ok(name.to_string())
}

/// Switch the working tree to a local branch. Remote branches are checked out
/// through a local tracking branch: an existing local branch is reused,
/// otherwise one is created at the remote tip with the remote configured as its
/// upstream. A dirty working tree is always refused (no forced checkout).
#[tauri::command]
pub fn git_checkout(
    workspace_path: String,
    branch_name: String,
) -> Result<GitCheckoutResult, String> {
    let (repo, _workspace, _prefix) = open_for_write(&workspace_path)?;
    let requested = normalize_branch_name(&branch_name)?;

    if worktree_has_changes(&repo)? {
        return Err(
            "DIRTY: The working tree has uncommitted changes. Commit or stash them before switching branches."
                .into(),
        );
    }

    let current = current_branch(&repo);

    let (local_name, target_ref) = match repo.find_branch(&requested, BranchType::Local) {
        Ok(branch) => {
            let full_name = branch
                .get()
                .name()
                .map(str::to_string)
                .ok_or_else(|| "This branch has no readable name".to_string())?;
            let name = branch
                .name()
                .ok()
                .flatten()
                .map(str::to_string)
                .ok_or_else(|| "This branch has no readable name".to_string())?;
            (name, full_name)
        }
        Err(_) => {
            let remote = repo
                .find_branch(&requested, BranchType::Remote)
                .map_err(|_| format!("Branch \"{requested}\" does not exist"))?;
            // origin/feature/x -> feature/x
            let local_name = requested
                .split_once('/')
                .map(|(_, rest)| rest.to_string())
                .filter(|rest| !rest.is_empty())
                .ok_or_else(|| "This remote branch has no local name".to_string())?;
            if repo.find_branch(&local_name, BranchType::Local).is_err() {
                let commit = remote
                    .get()
                    .peel_to_commit()
                    .map_err(|e| format!("Cannot read the remote branch ({e})"))?;
                let mut created = repo.branch(&local_name, &commit, false).map_err(|e| {
                    format!("Cannot create the local branch \"{local_name}\" ({e})")
                })?;
                // A missing remote configuration simply leaves the new local
                // branch without an upstream; the checkout still succeeds.
                let _ = created.set_upstream(Some(&requested));
            }
            (local_name.clone(), format!("refs/heads/{local_name}"))
        }
    };

    if current.as_deref() == Some(local_name.as_str()) {
        return Ok(GitCheckoutResult { branch: local_name });
    }

    // Check out the target tree while HEAD still points at the old branch, then
    // move HEAD. Doing it the other way round makes the index look staged
    // against the new HEAD and a safe checkout would leave the worktree behind.
    let target = repo
        .revparse_single(&target_ref)
        .map_err(|e| format!("Cannot read branch \"{local_name}\" ({e})"))?;
    let mut options = CheckoutBuilder::new();
    options.safe().remove_untracked(false).update_index(true);
    repo.checkout_tree(&target, Some(&mut options))
        .map_err(|e| format!("Cannot switch to branch \"{local_name}\" ({e})"))?;
    repo.set_head(&target_ref)
        .map_err(|e| format!("Cannot switch to branch \"{local_name}\" ({e})"))?;
    if let Ok(mut index) = repo.index() {
        let _ = index.read(false);
    }

    Ok(GitCheckoutResult { branch: local_name })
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
        let repo = Repository::init_opts(temp.path(), &mut options).expect("init repo");
        // Deterministic identity for the commit tests; never depend on the host
        // machine's global git config.
        {
            let mut config = repo.config().expect("repo config");
            config.set_str("user.name", "Test Author").expect("user name");
            config.set_str("user.email", "test@example.com").expect("user email");
        }
        repo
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
    fn log_attaches_refs_and_marks_local_only_commits() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        let base = stage_commit(&repo, "base");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false).expect("branch");
            repo.tag_lightweight("v1.0.0", base_commit.as_object(), false)
                .expect("tag");
        }

        // No upstream configured yet: refs are attached but nothing is local-only.
        let log = git_log(temp.display(), None, None).expect("log");
        assert_eq!(log.len(), 1);
        let head_branch = log[0]
            .refs
            .iter()
            .find(|reference| reference.kind == "branch" && reference.name == "main")
            .expect("main branch ref");
        assert!(head_branch.is_head, "main should be flagged as HEAD");
        assert!(log[0]
            .refs
            .iter()
            .any(|reference| reference.kind == "branch"
                && reference.name == "feature"
                && !reference.is_head));
        assert!(log[0]
            .refs
            .iter()
            .any(|reference| reference.kind == "tag" && reference.name == "v1.0.0"));
        assert!(log[0].refs.len() <= MAX_REFS_PER_COMMIT);
        assert!(!log[0].local_only, "no upstream means no local-only badge");

        // Track origin/main at the base commit, then commit locally.
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track origin")
            .expect("remote ref");
        {
            let mut branch = repo.find_branch("main", BranchType::Local).expect("main");
            branch.set_upstream(Some("origin/main")).expect("upstream");
        }
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "local work");

        let log = git_log(temp.display(), None, None).expect("log after upstream");
        assert_eq!(log.len(), 2);
        assert!(log[0].local_only, "new commit should be local-only");
        assert!(
            !log[1].local_only,
            "upstream commit should not be local-only"
        );
        assert!(
            log[0]
                .refs
                .iter()
                .any(|reference| reference.kind == "branch"
                    && reference.name == "main"
                    && reference.is_head),
            "HEAD branch ref should move to the new commit"
        );
        assert!(
            log[1]
                .refs
                .iter()
                .any(|reference| reference.kind == "remote" && reference.name == "origin/main"),
            "remote ref should decorate the tracked commit"
        );

        let detail = git_commit_detail(temp.display(), log[0].id.clone()).expect("detail");
        assert!(detail.commit.local_only);
        assert!(detail
            .commit
            .refs
            .iter()
            .any(|reference| reference.kind == "branch" && reference.is_head));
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

        let entries = git_status(temp.display(), Vec::new()).expect("status");
        let staged_entry = |rel: &str| entries.iter().find(|entry| entry.rel_path == rel && entry.staged);
        assert_eq!(staged_entry("src/app.ts").map(|entry| entry.status.as_str()), Some("modified"));
        assert_eq!(staged_entry("src/new.ts").map(|entry| entry.status.as_str()), Some("added"));

        // The backend also accepts a folder prefix instead of individual files.
        write_file(&repo, "src/deep/nested.txt", "nested\n");
        write_file(&repo, "src/deep/more/nested.md", "docs\n");
        let staged_folder = git_stage(temp.display(), vec!["src/deep".into()]).expect("stage folder");
        assert_eq!(staged_folder, 2);
        let entries = git_status(temp.display(), Vec::new()).expect("status");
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
        let log = git_log(temp.display(), None, None).expect("log");
        assert_eq!(log[0].id, result.id);
        assert_eq!(log[0].summary, "feat: working tree");
        assert!(git_status(temp.display(), Vec::new()).expect("status").is_empty());

        // Stage a fresh edit and unstage it again: the file stays tracked and
        // modified in the worktree, but leaves the index.
        write_file(&repo, "src/app.ts", "three\n");
        git_stage(temp.display(), vec!["src/app.ts".into()]).expect("stage edit");
        let unstaged = git_unstage(temp.display(), vec!["src/app.ts".into()]).expect("unstage");
        assert_eq!(unstaged, 1);
        let entries = git_status(temp.display(), Vec::new()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "src/app.ts" && !entry.staged && entry.status == "modified"));
        assert!(!entries
            .iter()
            .any(|entry| entry.rel_path == "src/app.ts" && entry.staged));
    }

    #[test]
    fn stage_and_unstage_support_the_initial_unborn_repository() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "draft.md", "draft\n");

        assert_eq!(git_stage(temp.display(), vec!["draft.md".into()]).expect("stage"), 1);
        let entries = git_status(temp.display(), Vec::new()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "draft.md" && entry.staged && entry.status == "added"));

        // No HEAD exists yet, so unstage falls back to removing the index entry.
        assert_eq!(git_unstage(temp.display(), vec!["draft.md".into()]).expect("unstage"), 1);
        let entries = git_status(temp.display(), Vec::new()).expect("status");
        assert!(entries
            .iter()
            .any(|entry| entry.rel_path == "draft.md" && !entry.staged && entry.status == "untracked"));
        assert!(git_log(temp.display(), None, None).expect("log").is_empty());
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
        assert_eq!(fs::read_to_string(workdir.join("tracked.txt")).unwrap(), "original\n");
        assert_eq!(fs::read_to_string(workdir.join("deleted.txt")).unwrap(), "keep me\n");
        assert!(workdir.join("untracked.txt").exists());
        let remaining = git_status(temp.display(), Vec::new()).expect("status");
        assert!(remaining.iter().all(|entry| entry.status == "untracked"));
        assert!(remaining.iter().all(|entry| !entry.staged));

        // Untracked files only disappear when the caller confirms it, and the
        // containing folders are never removed.
        let ignored = git_discard(temp.display(), vec!["nested".into()], false).expect("skip untracked");
        assert_eq!(ignored, 0);
        assert!(workdir.join("nested/untracked.txt").exists());

        let deleted = git_discard(temp.display(), vec!["nested".into()], true).expect("delete untracked");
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
        assert!(git_status(temp.display(), Vec::new()).expect("status").is_empty());
        let log = git_log(temp.display(), None, None).expect("log");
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

    #[test]
    fn branches_list_current_local_remote_upstream_and_recent_order() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        let base = stage_commit(&repo, "base");
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "ahead");

        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track main")
            .expect("remote main");
        repo.reference("refs/remotes/origin/feature", base, true, "track feature")
            .expect("remote feature");
        repo.reference("refs/remotes/origin/HEAD", base, true, "remote head alias")
            .expect("remote head");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false)
                .expect("feature");
        }
        {
            let mut main = repo.find_branch("main", BranchType::Local).expect("main");
            main.set_upstream(Some("origin/main"))
                .expect("main upstream");
        }

        let result = git_branches(temp.display(), Some(true)).expect("branches");
        assert_eq!(result.current.as_deref(), Some("main"));
        assert_eq!(result.remote_count, 2);
        assert!(result.branches.len() >= 3);

        let head = &result.branches[0];
        assert_eq!(head.name, "main");
        assert!(head.is_current && !head.is_remote);
        assert_eq!(head.full_name, "refs/heads/main");
        assert_eq!(head.upstream.as_deref(), Some("origin/main"));
        assert_eq!((head.ahead, head.behind), (1, 0));
        assert!(head.last_commit_time > 1_600_000_000_000);

        let feature = result
            .branches
            .iter()
            .find(|branch| branch.name == "feature")
            .expect("local feature branch");
        assert!(!feature.is_remote && !feature.is_current);
        assert_eq!(feature.full_name, "refs/heads/feature");
        assert!(feature.upstream.is_none());

        let remote_feature = result
            .branches
            .iter()
            .find(|branch| branch.name == "origin/feature")
            .expect("remote feature branch");
        assert!(remote_feature.is_remote && !remote_feature.is_current);
        assert_eq!(remote_feature.full_name, "refs/remotes/origin/feature");
        assert!(
            result
                .branches
                .iter()
                .all(|branch| branch.name != "origin/HEAD"),
            "remote HEAD alias must be skipped"
        );

        // Current first, then most recent commit time.
        let rest = &result.branches[1..];
        assert!(rest
            .windows(2)
            .all(|pair| pair[0].last_commit_time >= pair[1].last_commit_time));
    }

    #[test]
    fn branches_remote_rows_are_opt_in_and_remote_count_is_always_reported() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        write_file(&repo, "a.txt", "one\n");
        stage(&repo, "a.txt");
        let base = stage_commit(&repo, "base");
        write_file(&repo, "a.txt", "two\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "ahead");

        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        repo.reference("refs/remotes/origin/main", base, true, "track main")
            .expect("remote main");
        repo.reference("refs/remotes/origin/feature", base, true, "track feature")
            .expect("remote feature");
        repo.reference("refs/remotes/origin/HEAD", base, true, "remote head alias")
            .expect("remote head");
        {
            let base_commit = repo.find_commit(base).expect("base commit");
            repo.branch("feature", &base_commit, false)
                .expect("feature");
        }

        // Default (None) is the cheap local-only payload: no remote rows are
        // built, but the count is still available for the lazy button.
        let local_only = git_branches(temp.display(), None).expect("local branches");
        assert_eq!(local_only.current.as_deref(), Some("main"));
        assert_eq!(local_only.remote_count, 2);
        assert_eq!(
            local_only.branches.iter().filter(|branch| branch.is_remote).count(),
            0,
            "remote rows must not be built by default"
        );
        assert_eq!(local_only.branches.len(), 2);
        assert!(local_only.branches.iter().any(|branch| branch.name == "main"));
        assert!(local_only.branches.iter().any(|branch| branch.name == "feature"));

        // Explicit false behaves like the default.
        let explicit_false = git_branches(temp.display(), Some(false)).expect("false branches");
        assert_eq!(explicit_false.remote_count, 2);
        assert!(explicit_false.branches.iter().all(|branch| !branch.is_remote));

        // Opt-in: remote rows appear with the same metadata as before.
        let with_remote = git_branches(temp.display(), Some(true)).expect("all branches");
        assert_eq!(with_remote.remote_count, 2);
        let remote: Vec<&GitBranch> = with_remote
            .branches
            .iter()
            .filter(|branch| branch.is_remote)
            .collect();
        assert_eq!(remote.len(), 2);
        let origin_main = remote
            .iter()
            .find(|branch| branch.name == "origin/main")
            .expect("remote main row");
        assert_eq!(origin_main.full_name, "refs/remotes/origin/main");
        assert!(origin_main.last_commit_time > 1_600_000_000_000);
        assert!(
            with_remote
                .branches
                .iter()
                .all(|branch| branch.name != "origin/HEAD"),
            "remote HEAD alias must be skipped from rows and the count"
        );
    }

    #[test]
    fn checkout_switches_clean_branches_and_updates_the_worktree() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "main\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        {
            let base = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("base commit");
            repo.branch("feature", &base, false).expect("feature");
        }

        let checked_out = git_checkout(temp.display(), "feature".into()).expect("checkout feature");
        assert_eq!(checked_out.branch, "feature");
        assert_eq!(repo.head().unwrap().shorthand(), Some("feature"));
        assert_eq!(fs::read_to_string(workdir.join("a.txt")).unwrap(), "main\n");

        write_file(&repo, "a.txt", "feature\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "feature work");

        let back = git_checkout(temp.display(), "main".into()).expect("checkout main");
        assert_eq!(back.branch, "main");
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
        assert_eq!(fs::read_to_string(workdir.join("a.txt")).unwrap(), "main\n");
        assert!(!worktree_has_changes(&repo).expect("clean status"));

        // Re-checking out the current branch is a no-op, not an error.
        let same = git_checkout(temp.display(), "main".into()).expect("no-op checkout");
        assert_eq!(same.branch, "main");
    }

    #[test]
    fn checkout_refuses_a_dirty_worktree_and_leaves_it_untouched() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        write_file(&repo, "a.txt", "main\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        {
            let base = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("base commit");
            repo.branch("feature", &base, false).expect("feature");
        }

        write_file(&repo, "a.txt", "dirty\n");
        let error = git_checkout(temp.display(), "feature".into()).expect_err("dirty checkout");
        assert!(
            error.contains("DIRTY"),
            "dirty error should be tagged: {error}"
        );
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
        assert_eq!(
            fs::read_to_string(workdir.join("a.txt")).unwrap(),
            "dirty\n"
        );

        // Untracked files also count as a dirty worktree.
        git_discard(temp.display(), vec!["a.txt".into()], false).expect("restore tracked");
        write_file(&repo, "scratch.txt", "scratch\n");
        let error = git_checkout(temp.display(), "feature".into()).expect_err("untracked checkout");
        assert!(
            error.contains("DIRTY"),
            "untracked error should be tagged: {error}"
        );
        assert_eq!(repo.head().unwrap().shorthand(), Some("main"));
        assert!(workdir.join("scratch.txt").exists());
        let _ = fs::remove_file(workdir.join("scratch.txt"));
    }

    #[test]
    fn checkout_creates_a_local_tracking_branch_from_a_remote_branch() {
        let temp = TempDir::new();
        let repo = init_repo(&temp);
        let workdir = repo.workdir().expect("workdir").to_path_buf();
        repo.remote("origin", "https://example.com/lume.git")
            .expect("remote");
        write_file(&repo, "a.txt", "main\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "base");
        {
            let base = repo
                .find_commit(repo.head().unwrap().target().unwrap())
                .expect("base commit");
            repo.branch("remote-work", &base, false)
                .expect("remote work");
        }
        git_checkout(temp.display(), "remote-work".into()).expect("switch remote-work");
        write_file(&repo, "a.txt", "remote\n");
        stage(&repo, "a.txt");
        stage_commit(&repo, "remote work");
        let remote_tip = repo.head().unwrap().target().unwrap();
        git_checkout(temp.display(), "main".into()).expect("back to main");

        repo.reference(
            "refs/remotes/origin/remote-work",
            remote_tip,
            true,
            "remote work",
        )
        .expect("remote ref");
        {
            let mut stale = repo
                .find_branch("remote-work", BranchType::Local)
                .expect("local branch");
            stale.delete().expect("delete local branch");
        }

        let result =
            git_checkout(temp.display(), "origin/remote-work".into()).expect("remote checkout");
        assert_eq!(result.branch, "remote-work");
        assert_eq!(repo.head().unwrap().shorthand(), Some("remote-work"));
        assert_eq!(
            fs::read_to_string(workdir.join("a.txt")).unwrap(),
            "remote\n"
        );

        let local = repo
            .find_branch("remote-work", BranchType::Local)
            .expect("local tracking branch");
        let upstream = local.upstream().expect("upstream configured");
        assert_eq!(upstream.name().unwrap(), Some("origin/remote-work"));

        let branches = git_branches(temp.display(), None).expect("branches");
        let entry = branches
            .branches
            .iter()
            .find(|branch| branch.name == "remote-work" && !branch.is_remote)
            .expect("local branch entry");
        assert_eq!(entry.upstream.as_deref(), Some("origin/remote-work"));
        assert!(entry.is_current);

        assert!(git_checkout(temp.display(), "origin/missing".into()).is_err());
        assert!(git_checkout(temp.display(), "   ".into()).is_err());
        assert!(git_checkout(temp.display(), "-bad".into()).is_err());
    }
}
