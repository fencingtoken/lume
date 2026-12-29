//! Serializable git payloads shared by the command modules.
//!
//! Field names and serde attributes cross the Tauri IPC boundary, so they are
//! part of the renderer contract and must stay stable.

use serde::Serialize;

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
    /// Lines added / removed on this row's side (HEAD..index when staged,
    /// index..worktree otherwise). Left out for binary or large files,
    /// conflicts, and lists too long to diff on every refresh (status.rs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additions: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u32>,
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
    /// Every worktree of this repository, current first then main then by name.
    /// Empty outside a worktree-capable repository; a normal single checkout
    /// still yields its one main entry (the UI hides the section unless a
    /// linked worktree exists).
    pub worktrees: Vec<GitWorktree>,
}

/// One worktree of the current repository (the main checkout or a linked one).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktree {
    /// Canonical path of the worktree root.
    pub path: String,
    /// Folder name shown in the switcher.
    pub name: String,
    /// Branch checked out in this worktree; None for a detached HEAD.
    pub branch: Option<String>,
    /// Short HEAD commit id (empty for an unborn branch).
    pub head: String,
    /// True for the worktree that contains the workspace the command ran for.
    pub is_current: bool,
    /// True for the main worktree, which owns the shared git dir.
    pub is_main: bool,
    /// Whether this worktree has staged, unstaged or untracked changes — the
    /// same definition as GitInfo.dirty and the workspace switcher's dot.
    /// Read on the popover's own refresh, so a worktree hidden from the
    /// workspace switcher still tells the reader where uncommitted work sits.
    pub dirty: bool,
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
    /// Added / removed lines, computed natively (bounded LCS). Zero for binary.
    pub additions: u32,
    pub deletions: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_image: Option<String>,
}
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub id: String,
    pub short_id: String,
    pub summary: String,
}

/// What a fetch and fast-forward did to the current branch.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GitSyncResult {
    pub branch: String,
    /// The upstream branch as `origin/main`, without the ref prefix.
    pub upstream: String,
    /// True when HEAD moved: the branch was behind and is now at the upstream.
    pub updated: bool,
    /// Commits the local branch has that the upstream does not.
    pub ahead: u32,
    /// Commits the upstream had that the local branch did not.
    pub behind: u32,
    pub head: String,
    pub short_id: String,
}
