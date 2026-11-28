export type ThemeId = "paper" | "linen" | "ink" | "slate";

/** Which split-view pane owns the focused context (outline, save commands). */
export type PaneFocus = "primary" | "secondary";
export type ThemePreference = "system" | ThemeId;
/** Themes "Follow system" can use for a light / dark appearance. */
export type LightThemeId = "paper" | "linen";
export type DarkThemeId = "ink" | "slate";
export type Language = "zh" | "en";
export type CodeFontId = "jetbrains" | "system-mono" | "menlo";
export type DocWidth = "narrow" | "wide" | "full";

export interface AppSettings {
  theme: ThemePreference;
  /** Theme "Follow system" uses while macOS is in light appearance. */
  systemLightTheme: LightThemeId;
  /** Theme "Follow system" uses while macOS is in dark appearance. */
  systemDarkTheme: DarkThemeId;
  language: Language;
  codeFontSize: number;
  codeFontFamily: CodeFontId;
  docFontSize: number;
  wordWrap: boolean;
  lineNumbers: boolean;
  /** Diff views hide changes that only touch whitespace (like git diff -w). */
  diffIgnoreWhitespace: boolean;
  docWidth: DocWidth;
  docTableWrap: boolean;
  showOutline: boolean;
  sidebarWidth: number;
  outlineWidth: number;
  ignorePatterns: string[];
  showIgnored: boolean;
  reduceMotion: boolean;
  terminalHeight: number;
  /** 0.45–1.0; controls the alpha of title bar / sidebar / panel materials. */
  materialOpacity: number;
  /** Tab bar overflow behaviour: one scrolling row, or multiple wrapped rows. */
  tabBarMode: "scroll" | "wrap";
  /** Reload open files and refresh the tree when they change on disk. */
  autoRefresh: boolean;
  /** Text files open in an editor; images/PDF/Office/media stay read-only previews. */
  editableText: boolean;
  /** Initial Markdown view mode for a newly opened tab. */
  markdownDefaultMode: "preview" | "split" | "edit";
  /** How the Markdown editor shows markup: live preview (Obsidian-style) or plain text. */
  markdownEditStyle: "live" | "plain";
  /** Interface zoom in percent; one of UI_ZOOM_LEVELS (80–150). */
  uiZoom: number;
  /** Interface text size: base 12 / 13 / 14 px (src/lib/uiTextSize.ts). */
  uiTextSize: "small" | "standard" | "large";
  /** Terminal font size in px (11–20). */
  terminalFontSize: number;
}

/**
 * A workspace is one of three things:
 *
 * - `"folder"` — one folder opened with "Open Folder…" (the original model);
 * - `"file"` — one standalone file opened with "Open File…"; its parent folder
 *   stays the read scope so relative images and assets resolve;
 * - `"workspace"` — a multi-root group parsed from a `.code-workspace` file.
 *   A group owns one unified tab set and one tree section per root.
 *
 * Persisted sessions written before these fields existed have no `kind` and are
 * treated as folders.
 */
export type WorkspaceKind = "folder" | "file" | "workspace";

/** One folder root inside a workspace. Groups own several; folders own one. */
export interface WorkspaceRoot {
  /** Stable identity: the canonical root path (unique within a group). */
  id: string;
  path: string;
  name: string;
  isGit: boolean;
  gitBranch?: string | null;
  gitRoot?: string | null;
  /** False when the folder could not be reopened on the last launch. */
  available?: boolean;
}

export interface Workspace {
  id: string;
  name: string;
  /** First root (or the parent folder for standalone files); kept for compatibility. */
  path: string;
  isGit: boolean;
  gitBranch?: string | null;
  gitRoot?: string | null;
  addedAt: number;
  lastOpenedAt: number;
  ignore: string[];
  /** False when the folder could not be opened on the last launch (unmounted drive, moved folder…). */
  available?: boolean;
  /** Defaults to `"folder"` for sessions persisted before standalone files existed. */
  kind?: WorkspaceKind;
  /** Absolute path of the opened file; only set when `kind === "file"`. */
  entryFile?: string;
  /**
   * Folder roots. Folder workspaces have exactly one root (themselves),
   * multi-root groups have one per `.code-workspace` folder. Absent in sessions
   * persisted before multi-root workspaces existed.
   */
  roots?: WorkspaceRoot[];
  /** Canonical `.code-workspace` path; only set when `kind === "workspace"`. */
  specPath?: string;
}

/** Transient notice raised by a workspace-opening action, translated by the shell. */
export interface WorkspaceNotice {
  /** `folders-opened` kept for older entries; multi-root opens use `workspace-opened`. */
  kind: "folders-opened" | "workspace-opened";
  count: number;
  skipped: number;
}

/** Kind of a multi-root workspace layout action (add/remove root, spec reload). */
export type WorkspaceManageNoticeKind =
  | "root-added"
  | "root-removed"
  | "reloaded"
  | "error";

/**
 * Feedback for the root-management actions of a `.code-workspace` group.
 * Success notices render as a short sidebar toast; `error` renders inline above
 * the roots so a failed reload never looks like a successful one. Counts are the
 * numbers *after* the action.
 */
export interface WorkspaceManageNotice {
  kind: WorkspaceManageNoticeKind;
  /** Group the notice belongs to; a notice is never rendered on another group. */
  workspaceId?: string;
  count: number;
  /** Folders appended by the action (add / reload). */
  added?: number;
  /** Folders dropped by the action (remove / reload). */
  removed?: number;
  /** Reload only: folders that could not be opened and stay unavailable. */
  skipped?: number;
  /** Display name of the affected folder, when there is one. */
  name?: string;
  /** Native error text, kept as-is; only set for `kind === "error"`. */
  message?: string;
}

export interface FileNode {
  name: string;
  path: string;
  relPath: string;
  kind: "file" | "dir";
  size: number;
  isSymlink: boolean;
  hidden: boolean;
}

export interface FileContent {
  path: string;
  name: string;
  relPath: string;
  kind: "text" | "image" | "pdf" | "binary";
  content: string | null;
  encoding: string;
  size: number;
  truncated: boolean;
  eol: "lf" | "crlf" | "mixed";
  lines: number;
  mtime: number;
}

/** Result of fs_write: canonical path, new mtime (ms) and saved byte size. */
export interface WriteResult {
  path: string;
  mtime: number;
  size: number;
}

/** One entry of the native `fs_stat` probe (metadata only, no content). */
export interface FileStat {
  path: string;
  /** ms since the epoch, truncated exactly like WriteResult.mtime. */
  mtime: number;
  size: number;
}

/** Result of md_asset_write / md_asset_import (Markdown images and attachments). */
export interface MdAssetResult {
  /** Absolute path of the asset on disk. */
  path: string;
  /** Path relative to the Markdown document's folder, "/" separated. */
  relative: string;
  /** True when the call created the file (Undo may remove it with md_asset_remove). */
  created: boolean;
}

/**
 * Kind of a completed explorer file operation, for the sidebar toast.
 * `error` carries a localized failure message instead of a name.
 */
export type FileOpNoticeKind =
  | "created"
  | "renamed"
  | "moved"
  | "trashed"
  | "copied"
  | "cut"
  | "pasted"
  | "duplicated"
  | "error";

/** Transient notice raised after a create / rename / move / trash / clipboard action. */
export interface FileOpNotice {
  kind: FileOpNoticeKind;
  /** Display name of the affected entry (the new name after a rename). */
  name: string;
  /** Absolute path of the affected entry (the new path after a rename). */
  path: string;
  /** Localized failure text; only set when `kind === "error"`. */
  message?: string;
}

/** Explorer clipboard mode: copy leaves the source, cut moves it on paste. */
export type FileClipboardMode = "copy" | "cut";

/**
 * One entry held by the explorer file clipboard. The owning workspace and root
 * are captured so a multi-root group can paste into another root without
 * re-resolving the path, and so a rename of the source is not required.
 */
export interface ClipboardItem {
  /** Absolute, canonical path of the copied/cut entry. */
  path: string;
  /** Path relative to the folder root that owns it. */
  relPath: string;
  /** Display name (basename) at the time of the copy/cut. */
  name: string;
  kind: "file" | "dir";
  /** Workspace (folder, standalone file or multi-root group) that owns the entry. */
  workspaceId: string;
  /** Absolute folder root the entry lives under. */
  rootPath: string;
}

/**
 * In-memory copy/cut buffer for the explorer. Never persisted: a relaunch
 * starts with an empty clipboard. `items` is an array so a future multi-select
 * can paste several entries at once; the current UI puts one entry on it.
 */
export interface FileClipboard {
  mode: FileClipboardMode;
  items: ClipboardItem[];
  /**
   * System pasteboard changeCount right after Lume set this clipboard (Copy
   * also writes the file URLs there). A different current count means
   * another app copied since, so paste prefers the system pasteboard.
   * `undefined` while unknown (the native call is still pending).
   */
  pasteboardChange?: number | null;
}

/** One file or folder on the system pasteboard (Finder Copy) or in a drop. */
export interface OsClipboardFile {
  path: string;
  name: string;
  kind: "file" | "dir";
}

/** Snapshot of the system pasteboard (`os_clipboard_read`). */
export interface OsClipboard {
  /** NSPasteboard changeCount; null without a system pasteboard. */
  changeCount: number | null;
  files: OsClipboardFile[];
  /** Raw image data (PNG/TIFF) that paste saves as a PNG file. */
  image: boolean;
  text: string | null;
}

/**
 * What the system pasteboard declares (`os_clipboard_peek`): changeCount and
 * type list only, no data read. Cheap enough for every window focus.
 */
export interface OsClipboardPeek {
  /** NSPasteboard changeCount; null without a system pasteboard. */
  changeCount: number | null;
  /** File URLs are declared (not resolved: may be folders or missing entries). */
  files: boolean;
  /** PNG/TIFF data is declared and there are no file URLs. */
  image: boolean;
}

/**
 * Paths the system asked Lume to open: Finder "Open With", `open -a Lume`,
 * the `lume` command. Returned by `open_requests_ready` (the cold-launch
 * queue) and carried by the `lume://open-request` event afterwards. Paths
 * are absolute with a canonical parent folder, and already granted like a
 * Finder drop.
 */
export interface OpenRequest {
  paths: string[];
}

export interface TerminalInfo {
  id: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
}

/** Whether a program other than the shell owns the session's foreground. */
export interface TerminalForeground {
  busy: boolean;
  name: string | null;
}

export interface BinaryFile {
  path: string;
  name: string;
  size: number;
  mime: string;
  dataBase64: string;
}

/** One ZIP entry from the central directory (zip_list). */
export interface ZipEntryInfo {
  /** Stored path as lossy UTF-8; may contain "../" and is never extracted. */
  name: string;
  /** Uncompressed size declared by the archive. */
  size: number;
  compressedSize: number;
  isDir: boolean;
  encrypted: boolean;
  /** Local DOS timestamp as "YYYY-MM-DDTHH:MM:SS", null when invalid. */
  modified: string | null;
}

/** Result of zip_list: the first maxEntries entries (default 5000). */
export interface ZipListing {
  entries: ZipEntryInfo[];
  totalEntries: number;
  /** True when totalEntries > entries.length. */
  truncated: boolean;
}

/**
 * Result of zip_read_entry. Output stops at maxBytes (hard ceiling 64 MiB).
 * Errors start with ENCRYPTED:, UNSUPPORTED:, NOT_FOUND: or TOO_LARGE: when
 * the reason is known.
 */
export interface ZipEntryData {
  name: string;
  /** Uncompressed size declared by the archive (not trusted for reading). */
  size: number;
  /** True when the entry is longer than maxBytes and was cut there. */
  truncated: boolean;
  mime: string;
  dataBase64: string;
}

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

export interface SearchOptions {
  workspacePath: string;
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  include?: string | null;
  exclude?: string | null;
  ignore: string[];
  maxResults?: number;
}

export interface SearchHit {
  path: string;
  relPath: string;
  line: number;
  column: number;
  preview: string;
  matchStart: number;
  matchEnd: number;
}

export interface SearchResult {
  hits: SearchHit[];
  truncated: boolean;
  filesScanned: number;
}

/** A Python import resolved by the native module lookup. */
export interface PyImportResolution {
  path: string | null;
  dir: string | null;
  external: boolean;
  module: string;
}

/** One Python declaration found in a module/package. */
export interface PySymbolHit {
  path: string;
  line: number;
  column: number;
  preview: string;
  /** function | class | method | variable | attribute | property */
  kind: string;
  /** Enclosing class for methods, properties and attributes (incl. self.x assignments). */
  owner?: string | null;
  /** One-line declaration, e.g. "def load(self, path: str, *, strict: bool = False) -> Config". */
  signature?: string | null;
  /**
   * Type text: the annotation of a variable/attribute/parameterless property,
   * a function's return annotation, or the class of an obvious constructor call
   * (x = Client(...) -> "Client").
   */
  typeExpr?: string | null;
  /** Docstring, cleaned like inspect.cleandoc. */
  doc?: string | null;
  /** Decorator names as written without "@" and arguments, e.g. ["property"], ["dataclass"]. */
  decorators?: string[];
  /** Class bases as written, e.g. ["BaseModel"], ["abc.ABC"]. */
  bases?: string[];
}

/** Extra filters for py_find_symbols. */
export interface PyFindSymbolsOptions {
  /**
   * Only members (methods, properties, class attributes, self.x attributes) of
   * this class, following its bases (same module or imported) up to depth 3.
   */
  owner?: string;
}

/** What a top-level name means inside one Python file on disk. */
export interface PyNameResolution {
  /** The name is bound to a module (import x / import x as y / from pkg import submodule). */
  module: PyImportResolution | null;
  /** The name is bound to declarations: defined in the file or imported (following re-exports). */
  symbols: PySymbolHit[];
}

/** Zero-based position in a file, as the native Go xref commands report it. */
export interface GoPosition {
  line: number;
  /** Column in code points. */
  column: number;
  /** Column in UTF-16 code units. */
  columnUtf16: number;
  /** Offset from the file start in UTF-16 code units. */
  offsetUtf16: number;
}

/** A declaration or occurrence found by the native Go type checker. */
export interface GoLocation {
  path: string;
  /** Outside the workspace (GOROOT, module cache, ...). */
  external: boolean;
  /** Range of the identifier. */
  start: GoPosition;
  end: GoPosition;
  /** Trimmed source line of start (capped). */
  preview: string;
  name: string;
  /** var const type func method field param pkgname label builtin typeparam. */
  kind: string;
}

export interface GoHover {
  /** Declaration line, e.g. "func (c *Client) Do(req *Request) (*Response, error)". */
  signature: string;
  typeString: string;
  doc: string;
  /** The hovered identifier. */
  start: GoPosition | null;
  end: GoPosition | null;
  definition: GoLocation | null;
}

export interface GoImplementation extends GoLocation {
  /** The result is an interface type or interface method. */
  isInterface: boolean;
}

export interface GoReference extends GoLocation {
  /** This occurrence declares the symbol. */
  isDefinition: boolean;
  /**
   * Set for occurrences of a partner method (gopls semantics): an interface
   * method the queried method implements, or a method implementing it.
   */
  via: "interface" | "implementation" | null;
  /** Qualified receiver type of that partner method, e.g. "io.Reader" or "bytes.Buffer". */
  viaName: string | null;
}

/** One side of a two-file comparison. */
export interface CompareFileRef {
  /** Absolute, canonical file path. */
  path: string;
  /** Path relative to the folder root that owns it. */
  relPath: string;
  /** Display name (basename). */
  name: string;
}

/**
 * The file chosen with "Select for Compare". Lume keeps at most one per
 * workspace and drops it when that workspace is switched or closed.
 */
export interface CompareFileSelection extends CompareFileRef {
  /** Workspace (folder, standalone file or multi-root group) that owns the file. */
  workspaceId: string;
  /** Absolute folder root the file lives under (multi-root groups have several). */
  rootPath: string;
}

export type TabTarget =
  // line/column are one-shot reveal targets (1-based; column counts characters
  // like the native scanners). The viewer consumes them after revealing.
  | { kind: "file"; path: string; relPath: string; line?: number; column?: number }
  | { kind: "git-diff"; path: string; relPath: string; status: GitFileStatus; commitId?: string }
  // A multi-root workspace can show commits from several repositories, so a
  // commit tab remembers which root it came from. Older sessions omit it.
  | { kind: "commit"; commitId: string; rootPath?: string }
  // VS Code-style "Compare with Selected": two arbitrary text files side by
  // side. Read-only: never dirty, never saved. Both sides belong to workspaceId.
  | {
      kind: "file-diff";
      left: CompareFileRef;
      right: CompareFileRef;
      workspaceId: string;
    }
  // Branch / commit range comparison ("feature ↔ main"). Read-only. base and
  // head are revisions of the git root rootPath; head may be GIT_WORKTREE_REV.
  // The labels are fixed at open time (short ids, localized "working tree").
  | {
      kind: "git-range";
      rootPath: string;
      base: string;
      head: string;
      mode: GitRangeMode;
      baseLabel: string;
      headLabel: string;
    }
  | {
      kind: "git-story";
      rootPath: string;
    }
  // A file as it was in one commit ("Show the version before this change").
  // Read-only, never dirty, never watched and not restored after a restart.
  | {
      kind: "file-rev";
      /** Absolute path of the file in the worktree (language, scopes, tooltip). */
      path: string;
      /** Path inside that revision, relative to rootPath (renames differ from path). */
      relPath: string;
      /** Git root the revision belongs to (the workspacePath of git commands). */
      rootPath: string;
      /** Full commit id and its short form. */
      rev: string;
      shortRev: string;
      /** Commit time (ms) for the tooltip, when known. */
      time?: number;
      /** One-shot reveal target (1-based). */
      line?: number;
    };

export interface Tab {
  id: string;
  workspaceId: string;
  target: TabTarget;
  title: string;
  subtitle: string;
  preview: boolean;
  revealToken: number;
  /** Bumped when the file changed on disk; remounts the viewer to re-read it. */
  reloadToken?: number;
  /** The editor has unsaved changes. */
  dirty?: boolean;
  /** mtime (ms) of the version the editor last read/saved, for conflict detection. */
  savedMtime?: number;
  /**
   * The reloadToken of a reload the capped-batch recheck caused. That reload
   * records the disk mtime up front, so without this mark the remounted viewer
   * would take the new text for the reader's own write and show no change.
   */
  externalReload?: number;
  /** Incremented by save commands (Cmd+S, palette, native menu) to ask the editor to save. */
  saveToken?: number;
  /** The file changed on disk while this tab had unsaved edits. */
  externalChange?: boolean;
  /** A dependency/stdlib file opened read-only in the current workspace. */
  external?: boolean;
  /**
   * A file dropped from Finder that lives outside every workspace: read-only
   * (`external` is set too), shown with a marker, persisted with the session
   * and never located in the tree.
   */
  outside?: boolean;
}

/** Payload of the native `lume://fs-change` event and the browser mock event. */
export interface FsChangeEvent {
  /** Canonical workspace root. */
  workspace: string;
  /** Workspace-relative, forward-slash, deduped and capped paths. */
  paths: string[];
  /** Coarse batch hint: `modified` | `deleted` | `mixed`. */
  kind: string;
}

export type SidebarView = "files" | "git" | "search";

export interface PersistedSession {
  activeWorkspaceId: string | null;
  tabs: { workspaceId: string; target: TabTarget; outside?: boolean }[];
  activeTabByWorkspace: Record<string, string>;
  expanded: Record<string, string[]>;
  reading: Record<string, number>;
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  terminalOpen: boolean;
  /** Git blame annotations in code and plain Markdown editors (global toggle). */
  blameOpen?: boolean;
  /**
   * Unsaved editor drafts that survived the last persist (task-43). They are
   * keyed by stable file identity, not by runtime tab id, and are re-attached to
   * the restored tabs on launch. Absent in sessions written by older builds.
   */
  drafts?: PersistedDraft[];
  /**
   * "Viewed" marks of the Changes review (task-8): per root path, per
   * root-relative file, a fingerprint of the file's diff when it was marked.
   * Only fingerprints are stored, never file content. Absent in older builds.
   */
  reviewed?: PersistedReview;
}

/** One file marked as viewed: fingerprint of its HEAD..worktree diff and when. */
export interface PersistedReviewMark {
  fp: string;
  at: number;
}

/** Version-tagged review marks: root path -> relative path -> mark. */
export interface PersistedReview {
  version: 1;
  roots: Record<string, Record<string, PersistedReviewMark>>;
}

/**
 * One unsaved editor draft as written to the persisted state file.
 *
 * The identity is `workspaceId` + `kind` + `path` (see `draftKeyFor`), so a
 * draft follows a file across a rename and can be re-attached after a restart
 * even when the runtime tab id changed. Only editable text files produce drafts:
 * diff, commit, image, PDF, Office, media, archive and notebook tabs never do.
 */
export interface PersistedDraft {
  /** Stable identity string: `workspaceId\0kind\0path`. */
  key: string;
  /** Workspace (folder, standalone file or multi-root group) that owns the file. */
  workspaceId: string;
  /** Tab target kind; only `"file"` is persistable. */
  kind: "file";
  /** Absolute, canonical file path of the tab the draft belongs to. */
  path: string;
  /** Runtime tab id at persist time; informational, recomputed on hydrate. */
  tabId: string;
  /** The unsaved editor text. */
  text: string;
  /** mtime (ms) of the disk version the editor loaded/saved last (conflict detection). */
  savedMtime?: number;
  /** Epoch ms of the last draft update; newest record wins when duplicates exist. */
  updatedAt: number;
}

/**
 * Transient toast for draft recovery: either "unsaved edits were restored" on
 * launch or "some drafts are too large to keep" when the size caps are hit.
 */
export type DraftNotice =
  | { kind: "restored"; count: number }
  | { kind: "size"; count: number; limit: number }
  | { kind: "total"; count: number; limit: number };

export interface PersistedState {
  settings: AppSettings;
  workspaces: Workspace[];
  session: PersistedSession;
}

export interface ViewerProps {
  tab: Tab;
  workspace: Workspace;
  active: boolean;
}

/** A TS/JS declaration found by the native scanner (ts_definition, ts_hover). */
export interface TsLocation {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based, in code points. */
  column: number;
  /** 1-based, in UTF-16 code units (the editor's unit). */
  columnUtf16: number;
  /** Outside the workspace or inside node_modules. */
  external: boolean;
  /** function | class | interface | type | enum | method | property | const | parameter | module | ... */
  kind: string;
  name: string;
  /** Declared signature, e.g. "function load(path: string): Promise<Config>". */
  signature?: string | null;
  /** JSDoc text without the comment markers. */
  doc?: string | null;
  /** e.g. "src/lib · ipc.ts:42" or "react · index.d.ts:1696". */
  detail: string;
}

export interface TsDefinition {
  locations: TsLocation[];
  /** A same-file member-name match: the receiver type was not explicit. */
  approximate: boolean;
}

export interface TsHover {
  name: string;
  kind: string;
  signature: string;
  doc?: string | null;
  location: TsLocation | null;
  approximate: boolean;
}

/** A Java declaration found by the native scanner (java_definition, java_hover). */
export interface JavaLocation {
  /** Absolute, canonical. */
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based, in code points. */
  column: number;
  /** 1-based, in UTF-16 code units (the editor's unit). */
  columnUtf16: number;
  /** Outside the workspace. */
  external: boolean;
  /** class | interface | enum | method | field | constant | parameter | local */
  kind: string;
  name: string;
  /** Declared signature, e.g. "public static Document parse(String html)". */
  signature?: string | null;
  /** First paragraph of the Javadoc, inline tags resolved. */
  doc?: string | null;
  /** e.g. "src/main/java/org/jsoup · Jsoup.java:29". */
  detail: string;
}

export interface JavaDefinition {
  /** Empty: unresolved (the viewer runs its generic declaration search). */
  locations: JavaLocation[];
  approximate: boolean;
}

export interface JavaHover {
  name: string;
  kind: string;
  signature: string;
  doc?: string | null;
  location: JavaLocation | null;
  approximate: boolean;
}

/** One outline entry from java_outline (same shape as ts_outline). */
export type JavaOutlineSymbol = TsOutlineSymbol;

/** One outline entry from ts_outline. */
export interface TsOutlineSymbol {
  name: string;
  /** A CodeSymbolKind. */
  kind: string;
  line: number;
  column: number;
  columnUtf16: number;
  depth: number;
  detail?: string | null;
}
