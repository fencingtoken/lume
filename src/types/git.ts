// Payloads of the git_* commands (src-tauri/src/git).
// Re-exported by src/types.ts; import from "@/types".

export type GitFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "untracked"
  | "renamed"
  | "conflicted";

export interface GitStatusEntry {
  path: string;
  relPath: string;
  status: GitFileStatus;
  staged: boolean;
  /** Previous path of a renamed entry; commit rows need it for "old → new". */
  oldPath?: string | null;
  /**
   * Lines added / removed on this row's side (HEAD..index when staged,
   * index..worktree otherwise). Absent for binary or large files, conflicts
   * and long lists (src-tauri/src/git/status.rs).
   */
  additions?: number | null;
  deletions?: number | null;
}

export interface GitInfo {
  root: string;
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  head: string;
  headShort: string;
  remote: string | null;
}

/** git_status_and_info: one root's info and status from a single status walk. */
export interface GitSnapshot {
  info: GitInfo;
  status: GitStatusEntry[];
}

/** git_head_text: the HEAD version of one file (live gutter baseline). */
export interface GitHeadText {
  /** HEAD commit id the text was read from; empty for an unborn HEAD. */
  head: string;
  /** "absent": not in HEAD (new or untracked file). */
  state: "text" | "absent" | "binary" | "submodule";
  text: string;
}

/** One branch row returned by git_branches for the title-bar switcher. */
export interface GitBranch {
  /** Short display name: `main` for local, `origin/main` for remote refs. */
  name: string;
  /** Canonical ref name: `refs/heads/main` or `refs/remotes/origin/main`. */
  fullName: string;
  isRemote: boolean;
  isCurrent: boolean;
  /** Upstream shorthand of a local branch (`origin/main`), when configured. */
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Author time of the branch tip in milliseconds. */
  lastCommitTime: number;
}

/** Result of git_branches. */
export interface GitBranches {
  /** Canonical current branch from HEAD shorthand; null for a detached HEAD. */
  current: string | null;
  /** Local branches by default, or local + remote when includeRemote is set. */
  branches: GitBranch[];
  /**
   * Total number of remote branch refs (origin/HEAD excluded). Always reported
   * so the switcher can offer "Remote branches (N)" without loading them.
   */
  remoteCount: number;
  /** Every worktree of this repository, current first then main then by name. */
  worktrees: GitWorktree[];
}

/** One worktree of the current repository (the main checkout or a linked one). */
export interface GitWorktree {
  /** Canonical path of the worktree root. */
  path: string;
  /** Folder name shown in the switcher. */
  name: string;
  /** Branch checked out in this worktree; null for a detached HEAD. */
  branch: string | null;
  /** Short HEAD commit id (empty for an unborn branch). */
  head: string;
  /** True for the worktree that contains the workspace the command ran for. */
  isCurrent: boolean;
  /** True for the main worktree, which owns the shared git dir. */
  isMain: boolean;
  /** Staged, unstaged or untracked changes; same definition as GitInfo.dirty. */
  dirty: boolean;
}

/** Result of git_checkout: the local branch that is now checked out. */
export interface GitCheckoutResult {
  branch: string;
}

export type GitCommitRefKind = "branch" | "remote" | "tag";

/** A branch, remote branch or tag pointing at a commit. */
export interface GitCommitRef {
  /** Short name: `main`, `origin/main` or `v1.2.0`. */
  name: string;
  kind: GitCommitRefKind;
  /** True when this reference is the current HEAD branch (or tag). */
  isHead: boolean;
}

export interface GitCommit {
  id: string;
  shortId: string;
  summary: string;
  body: string;
  author: string;
  email: string;
  time: number;
  parents: string[];
  /** HEAD first, then local branch, remote branch and tag (capped server-side). */
  refs?: GitCommitRef[];
  /** True when the commit is not reachable from the HEAD branch upstream. */
  localOnly?: boolean;
}

/** Result of git_commit: the new HEAD commit and its first message line. */
/** What a fetch and fast-forward did to the current branch (git_sync). */
export interface GitSyncResult {
  branch: string;
  /** The upstream branch as origin/main, without the ref prefix. */
  upstream: string;
  /** True when HEAD moved: the branch was behind and is now at the upstream. */
  updated: boolean;
  /** Commits the local branch has that the upstream does not. */
  ahead: number;
  /** Commits the upstream had that the local branch did not. */
  behind: number;
  head: string;
  shortId: string;
}

export interface GitCommitResult {
  id: string;
  shortId: string;
  summary: string;
}

export interface GitCommitFile {
  path: string;
  oldPath: string | null;
  status: GitFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface GitCommitDetail {
  commit: GitCommit;
  files: GitCommitFile[];
}

/** Head revision that stands for the working tree in a range comparison. */
export const GIT_WORKTREE_REV = ":worktree";

/** "mergeBase" = git diff base...head (since the fork); "direct" = base head. */
export type GitRangeMode = "mergeBase" | "direct";

export interface GitRangeEnd {
  rev: string;
  /** Full commit id; empty for the working tree. */
  id: string;
  shortId: string;
  summary: string;
  worktree: boolean;
}

export interface GitRangeDiff {
  base: GitRangeEnd;
  head: GitRangeEnd;
  mode: GitRangeMode;
  mergeBase: string | null;
  ahead: number;
  behind: number;
  /** Repository-relative paths, capped (see truncated / totalFiles). */
  files: GitCommitFile[];
  totalFiles: number;
  additions: number;
  deletions: number;
  truncated: boolean;
}

/** Result state of git_blame; anything but "ok" carries no hunks. */
export type GitBlameState =
  | "ok"
  | "not-repo"
  | "untracked"
  | "binary"
  | "submodule"
  | "missing"
  | "too-large"
  // A newer request for the same file with a different target superseded this one.
  | "cancelled";

/**
 * One run of lines attributed to one commit. Lines are 1-based and inclusive.
 * Adjacent runs of one commit stay separate when their original lines are not
 * contiguous, so origStartLine + offset is always exact.
 */
export interface GitBlameHunk {
  startLine: number;
  endLine: number;
  /** Full commit id; null for lines not committed yet (staged ones included). */
  commit: string | null;
  /** Path and first line of this run inside that commit (rename aware). */
  origPath: string;
  origStartLine: number;
}

export interface GitBlameCommit {
  oid: string;
  shortOid: string;
  author: string;
  authorEmail: string;
  /** Author time in unix seconds (GitCommit.time is milliseconds). */
  time: number;
  summary: string;
  /** First lines (up to 20) of the commit message. */
  message: string;
  parents: string[];
  isBoundary: boolean;
}

/** Result of git_blame for the saved worktree file (rev null) or a revision. */
export interface GitBlame {
  state: GitBlameState;
  relPath: string;
  /** Echo of the requested revision, resolved to a full id. */
  rev: string | null;
  /** Lines of the blamed text. */
  lineCount: number;
  /** True when only the requested range was computed. */
  partial: boolean;
  /** Ascending, non-overlapping. */
  hunks: GitBlameHunk[];
  /** Commits the hunks reference, keyed by full id. */
  commits: Record<string, GitBlameCommit>;
}

/** Line range (1-based, inclusive) for a fast first git_blame answer. */
export interface GitBlameRange {
  startLine: number;
  endLine: number;
}

/** Result of git_file_at: one file as it was in a commit. */
export interface GitFileAt {
  state: "ok" | "not-repo" | "missing" | "binary" | "submodule" | "too-large";
  relPath: string;
  rev: string;
  shortRev: string;
  text: string;
  truncated: boolean;
  /** First parent commit, and the file's path there (null when absent). */
  parentId: string | null;
  parentPath: string | null;
}

/** Result of git_line_before: where a line was in the commit's first parent. */
export interface GitLineBefore {
  state: "ok" | "root-commit" | "not-in-parent";
  parentId: string | null;
  parentShortId: string | null;
  relPath: string | null;
  line: number | null;
  /** False when the commit added the line; line is then the nearest context line. */
  exact: boolean;
}

export interface GitDiff {
  path: string;
  oldPath: string | null;
  original: string;
  modified: string;
  binary: boolean;
  status: GitFileStatus;
  /** Added / removed lines, computed natively with the bounded LCS. Zero for binary. */
  additions: number;
  deletions: number;
  /**
   * Image URLs for the image diff, never inline bytes in the app: lume://
   * blob or file URLs (CORS-enabled for the app origin, so pixel mode can read
   * them into a canvas). The browser mock sends data: URLs.
   */
  originalImage?: string | null;
  modifiedImage?: string | null;
}

/** One hunk of the working tree: "unstaged" is index -> worktree, "staged" is HEAD -> index. */
export interface GitHunk {
  id: string;
  side: "unstaged" | "staged";
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** 1-based worktree line the hunk sits above. */
  anchorLine: number;
  /** Hunk lines with " ", "+", "-" prefixes; sent back to prove the hunk is current. */
  body: string;
}

export interface GitHunkSet {
  unstaged: GitHunk[];
  staged: GitHunk[];
  /** Why per-hunk actions are unavailable, or null when they work. */
  unsupported:
    | "untracked"
    | "new"
    | "deleted"
    | "renamed"
    | "typechange"
    | "conflicted"
    | "binary"
    | null;
}

export type GitHunkOp = "stage" | "unstage" | "discard";
