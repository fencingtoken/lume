export type ThemeId = "paper" | "linen" | "ink" | "slate";
export type ThemePreference = "system" | ThemeId;
export type Language = "zh" | "en";
export type CodeFontId = "jetbrains" | "system-mono" | "menlo";
export type DocWidth = "narrow" | "wide";

export interface AppSettings {
  theme: ThemePreference;
  language: Language;
  codeFontSize: number;
  codeFontFamily: CodeFontId;
  docFontSize: number;
  wordWrap: boolean;
  lineNumbers: boolean;
  docWidth: DocWidth;
  showOutline: boolean;
  sidebarWidth: number;
  outlineWidth: number;
  ignorePatterns: string[];
  showIgnored: boolean;
  reduceMotion: boolean;
  terminalHeight: number;
  /** 0.45–1.0; controls the alpha of title bar / sidebar / panel materials. */
  materialOpacity: number;
  /** Reload open files and refresh the tree when they change on disk. */
  autoRefresh: boolean;
}

/**
 * A workspace is either a folder the user opened (the original model) or a
 * standalone file opened with "Open File…". Standalone workspaces still register
 * their parent folder as the read scope so relative images and assets resolve.
 * Persisted sessions written before this field existed have no `kind` and are
 * treated as folders.
 */
export type WorkspaceKind = "folder" | "file";

export interface Workspace {
  id: string;
  name: string;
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
}

/** Transient notice raised by a workspace-opening action, translated by the shell. */
export interface WorkspaceNotice {
  kind: "folders-opened";
  count: number;
  skipped: number;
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

export interface TerminalInfo {
  id: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface BinaryFile {
  path: string;
  name: string;
  size: number;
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

export interface GitCommit {
  id: string;
  shortId: string;
  summary: string;
  body: string;
  author: string;
  email: string;
  time: number;
  parents: string[];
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

export interface GitDiff {
  path: string;
  oldPath: string | null;
  original: string;
  modified: string;
  binary: boolean;
  status: GitFileStatus;
}

export interface SearchOptions {
  workspacePath: string;
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  include?: string | null;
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

export type TabTarget =
  | { kind: "file"; path: string; relPath: string; line?: number }
  | { kind: "git-diff"; path: string; relPath: string; status: GitFileStatus; commitId?: string }
  | { kind: "commit"; commitId: string };

export interface Tab {
  id: string;
  workspaceId: string;
  target: TabTarget;
  title: string;
  subtitle: string;
  preview: boolean;
  pinned: boolean;
  revealToken: number;
  /** Bumped when the file changed on disk; remounts the viewer to re-read it. */
  reloadToken?: number;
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
  tabs: { workspaceId: string; target: TabTarget; pinned: boolean }[];
  activeTabByWorkspace: Record<string, string>;
  expanded: Record<string, string[]>;
  reading: Record<string, number>;
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  terminalOpen: boolean;
}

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
