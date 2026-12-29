import type {
  AppSettings,
  BinaryFile,
  Language,
  FileContent,
  FileNode,
  GitBlame,
  GitBlameRange,
  GitBranches,
  GitCheckoutResult,
  GitCommit,
  GitCommitDetail,
  GitRangeDiff,
  GitRangeMode,
  GitCommitResult,
  GitSyncResult,
  GitDiff,
  GitHunk,
  GitHunkOp,
  GitHunkSet,
  GitFileAt,
  GitHeadText,
  GitInfo,
  GitLineBefore,
  GitSnapshot,
  GitStatusEntry,
  GoHover,
  GoImplementation,
  GoLocation,
  GoOutlineSymbol,
  GoReference,
  MdAssetResult,
  OsClipboard,
  OsClipboardFile,
  OsClipboardPeek,
  OpenRequest,
  PyDefinition,
  PyHover,
  PyOutlineSymbol,
  PersistedState,
  SearchOptions,
  SearchResult,
  TerminalForeground,
  TerminalInfo,
  JavaDefinition,
  JavaHover,
  JavaOutlineSymbol,
  TsDefinition,
  TsHover,
  TsOutlineSymbol,
  Workspace,
  WriteResult,
  FileStat,
  DiffStats,
  ZipEntryData,
  ZipListing,
} from "@/types";
import { isTauri, platform } from "./platform";
import { invalidatePrefetchedFile } from "./filePrefetch";
import { joinPath, normalizeSlashes } from "./path";

// The browser mock only backs `pnpm dev` and the e2e suites. Loading it on
// demand keeps its fixtures out of the production startup bundle.
const loadMock = () => import("@/mock");

async function invoke<T>(command: string, args?: object): Promise<T> {
  if (!isTauri) {
    const { mockInvoke } = await loadMock();
    return mockInvoke<T>(command, args as Record<string, unknown> | undefined);
  }
  const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
  return tauriInvoke<T>(command, args as Record<string, unknown> | undefined);
}

/**
 * Drop prefetched bytes of paths a successful write, rename or delete just
 * changed. The watcher event arrives ~250 ms later, after a reloading viewer
 * (e.g. Replace All) may already have consumed the stale payload.
 */
function afterDiskChange(...paths: string[]) {
  return <T>(result: T): T => {
    for (const path of paths) invalidatePrefetchedFile(path);
    return result;
  };
}


/**
 * Disk writes Lume made itself (saves, Replace All, renames, new files, Git
 * discard), so the watcher batch they cause is not taken for an external edit.
 * Each record is the mtime and size the file had right after the write; the
 * watcher handler compares them with a fresh fs_stat. Records live for
 * OWN_WRITE_TTL, and only OWN_WRITE_MATCHED_TTL once a batch matched them (a
 * second batch can still report the same write), so a much later external edit
 * that happens to land on the same mtime is never mistaken for Lume's own.
 */
export interface OwnWrite {
  mtime: number;
  size: number;
}

interface OwnWriteRecord extends OwnWrite {
  expires: number;
}

export const OWN_WRITE_TTL = 10_000;
export const OWN_WRITE_MATCHED_TTL = 2_000;
const OWN_WRITES_PER_PATH = 4;

const ownWrites = new Map<string, OwnWriteRecord[]>();
const ownWritesPending = new Map<string, Set<Promise<unknown>>>();

function ownWriteKey(path: string): string {
  return normalizeSlashes(path.trim()).replace(/\/+$/, "");
}

function liveOwnWrites(key: string, now: number): OwnWriteRecord[] {
  const records = ownWrites.get(key);
  if (!records) return [];
  const live = records.filter((record) => record.expires > now);
  if (live.length === 0) ownWrites.delete(key);
  else if (live.length !== records.length) ownWrites.set(key, live);
  return live;
}

/** Remember one write by Lume (oldest first, a few per path). */
export function noteOwnWrite(path: string, write: OwnWrite, now = Date.now()): void {
  if (!Number.isFinite(write.mtime) || !Number.isFinite(write.size)) return;
  const key = ownWriteKey(path);
  const records = liveOwnWrites(key, now).filter((record) => record.mtime !== write.mtime || record.size !== write.size);
  records.push({ mtime: write.mtime, size: write.size, expires: now + OWN_WRITE_TTL });
  ownWrites.set(key, records.slice(-OWN_WRITES_PER_PATH));
  // Expired paths are dropped lazily; this sweep keeps idle paths from piling up.
  if (ownWrites.size > 256) for (const other of [...ownWrites.keys()]) liveOwnWrites(other, now);
}

/** A batch matched this write: keep it only for a short grace period. */
export function consumeOwnWrite(path: string, write: OwnWrite, now = Date.now()): void {
  const key = ownWriteKey(path);
  for (const record of liveOwnWrites(key, now)) {
    if (record.mtime === write.mtime && record.size === write.size) {
      record.expires = Math.min(record.expires, now + OWN_WRITE_MATCHED_TTL);
    }
  }
}

/** True while Lume has a recent or in-flight write for the path. */
export function hasOwnWrites(path: string, now = Date.now()): boolean {
  const key = ownWriteKey(path);
  return ownWritesPending.has(key) || liveOwnWrites(key, now).length > 0;
}

/** Recent writes per path (oldest first), after any in-flight write settled. */
export async function ownWritesFor(paths: readonly string[]): Promise<Map<string, OwnWrite[]>> {
  const waits = paths.flatMap((path) => [...(ownWritesPending.get(ownWriteKey(path)) ?? [])]);
  if (waits.length > 0) await Promise.allSettled(waits);
  const now = Date.now();
  return new Map(
    paths.map((path) => [path, liveOwnWrites(ownWriteKey(path), now).map(({ mtime, size }) => ({ mtime, size }))]),
  );
}

/** Mark paths as being written until `work` settles, then record what it wrote. */
function trackOwnWrite<T>(paths: readonly string[], work: () => Promise<T>, record: (result: T) => Promise<void> | void): Promise<T> {
  const keys = [...new Set(paths.map(ownWriteKey))];
  const run = (async () => {
    const result = await work();
    try {
      await record(result);
    } catch {
      // A failed probe only means the next batch is judged without a record.
    }
    return result;
  })();
  for (const key of keys) {
    let set = ownWritesPending.get(key);
    if (!set) ownWritesPending.set(key, (set = new Set()));
    set.add(run);
  }
  const done = () => {
    for (const key of keys) {
      const set = ownWritesPending.get(key);
      set?.delete(run);
      if (set && set.size === 0) ownWritesPending.delete(key);
    }
  };
  run.then(done, done);
  return run;
}

/** Paths per probe; the native command caps one fs_stat call at 256. */
const STAT_CHUNK = 256;

/** Record the current mtime/size of paths Lume just changed without a WriteResult. */
async function noteOwnStats(paths: readonly string[]): Promise<void> {
  for (let start = 0; start < paths.length; start += STAT_CHUNK) {
    const chunk = paths.slice(start, start + STAT_CHUNK);
    const stats = await invoke<(FileStat | null)[]>("fs_stat", { paths: chunk });
    chunk.forEach((path, index) => {
      const stat = stats[index];
      if (stat) noteOwnWrite(path, stat);
    });
  }
}

/** Files a folder Git discard may restore; a watcher batch probes open tabs only. */
const DISCARD_FILE_CAP = 1024;

/** Every file below a discarded folder prefix, depth first (capped). */
async function collectFolderFiles(workspacePath: string, relPath: string, out: string[]): Promise<void> {
  if (out.length >= DISCARD_FILE_CAP) return;
  let nodes: FileNode[];
  try {
    nodes = await invoke<FileNode[]>("fs_list_dir", { workspacePath, relPath, ignore: [], showIgnored: true });
  } catch {
    // Missing or unreadable: the watcher has nothing to report either.
    return;
  }
  for (const node of nodes) {
    if (out.length >= DISCARD_FILE_CAP) return;
    if (node.kind === "file") out.push(node.path);
    else await collectFolderFiles(workspacePath, node.relPath, out);
  }
}

/**
 * Paths whose post-discard mtime/size Lume must remember. Git discard takes
 * file paths or folder prefixes, while the watcher reports the restored files
 * themselves: a discarded folder is expanded, so a tab below it still matches
 * its own write. Requested paths stay in the list for pending coverage.
 */
async function discardOwnWriteTargets(workspacePath: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const files = paths.map((rel) => joinPath(workspacePath, rel));
  const stats = await invoke<(FileStat | null)[]>("fs_stat", { paths: files }).catch(() =>
    files.map(() => null),
  );
  const extra: string[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    // A folder has no stat entry of its own (missing paths answer null too).
    if (!stats[index]) await collectFolderFiles(workspacePath, paths[index], extra);
  }
  return [...new Set([...files, ...extra])].slice(0, DISCARD_FILE_CAP + files.length);
}

/** Result of the native `cli_install` / `cli_uninstall` commands (src-tauri/src/app/cli_install.rs). */
export type CliOutcome =
  | { kind: "installed"; link: string; script: string }
  | { kind: "uninstalled"; link: string }
  | { kind: "notInstalled"; link: string }
  | { kind: "foreign"; link: string; target: string | null }
  | { kind: "blocked"; link: string }
  | { kind: "notBundled" }
  | { kind: "cancelled" };

export interface WorkspaceSpecFolder {
  path: string;
  name: string;
}

/** Result of parsing a VS Code `.code-workspace` file (native command `workspace_read_spec`). */
export interface WorkspaceSpec {
  folders: WorkspaceSpecFolder[];
  /** Folders that were listed in the file but are missing or not directories. */
  skipped: number;
  /** Canonical spec path: the multi-root group id derives from it. */
  specPath?: string;
  /** Top-level display name; falls back to the spec file name. */
  name?: string;
}

/**
 * Browser-mock seam for the native pickers. The desktop build always asks the
 * system dialog; the browser build (and Playwright) can override a value or
 * return `null` to simulate a cancelled dialog.
 */
export interface MockOpenDialogState {
  file?: string | null;
  folder?: string | null;
  workspaceFile?: string | null;
  workspaceSpec?: WorkspaceSpec | null;
  /** Browser-mock path returned by the create-workspace save dialog. */
  workspaceSavePath?: string | null;
  /**
   * Per-spec fixture map, keyed by the spec path. `readWorkspaceSpec` prefers it
   * over `workspaceSpec` so a root-management test can model the workspace file
   * changing on disk between a reload and the next open. `null` throws, which is
   * how the "file was deleted / is unreadable" path is covered.
   */
  specFiles?: Record<string, WorkspaceSpec | null>;
}

declare global {
  interface Window {
    __lumeMockOpen?: MockOpenDialogState;
  }
}

const MOCK_FILE_PATH = "/Users/demo/atlas/docs/architecture.md";
const MOCK_WORKSPACE_FILE = "/Users/demo/lume.code-workspace";
const MOCK_WORKSPACE_SPEC: WorkspaceSpec = {
  folders: [
    { path: "/Users/demo/atlas", name: "atlas" },
    { path: "/Users/demo/field-notes", name: "field-notes" },
    { path: "/Users/demo/research", name: "research" },
  ],
  skipped: 0,
};

function mockDialogValue<K extends keyof MockOpenDialogState>(
  key: K,
): MockOpenDialogState[K] | undefined {
  if (typeof window === "undefined") return undefined;
  const state = window.__lumeMockOpen;
  if (!state || !Object.prototype.hasOwnProperty.call(state, key)) return undefined;
  return state[key];
}

export const api = {
  stateLoad: () => invoke<PersistedState>("state_load"),
  stateSave: (state: PersistedState) => invoke<void>("state_save", { state }),
  workspaceOpen: (path: string) => invoke<Workspace>("workspace_open", { path }),
  workspaceClose: (path: string) => invoke<void>("workspace_close", { path }),
  // Watching is native-only: the browser mock has no filesystem to observe.
  // `ignore`/`showIgnored` are the tree's effective settings, so the watcher
  // drops exactly the changes the tree cannot show; omitted, the defaults apply.
  // `open` lists the absolute paths of open tabs below the root (at most 500),
  // which report even when a rule hides them; omitted on configure, it is kept.
  fsWatchStart: (path: string, ignore?: string[], showIgnored?: boolean, open?: string[]) =>
    isTauri ? invoke<void>("fs_watch_start", { path, ignore, showIgnored, open }) : Promise.resolve(),
  fsWatchConfigure: (path: string, ignore: string[], showIgnored: boolean, open?: string[]) =>
    isTauri ? invoke<void>("fs_watch_configure", { path, ignore, showIgnored, open }) : Promise.resolve(),
  fsWatchStop: (path: string) => (isTauri ? invoke<void>("fs_watch_stop", { path }) : Promise.resolve()),
  setAppLanguage: (language: Language) => invoke<void>("set_app_language", { language }),
  /** Link /usr/local/bin/lume to the script in this app bundle (may ask for an admin password). */
  cliInstall: () =>
    isTauri ? invoke<CliOutcome>("cli_install") : Promise.resolve<CliOutcome>({ kind: "notBundled" }),
  /** Remove /usr/local/bin/lume only when it points at this app bundle. */
  cliUninstall: () =>
    isTauri ? invoke<CliOutcome>("cli_uninstall") : Promise.resolve<CliOutcome>({ kind: "notBundled" }),
  terminalCreate: (cwd: string | null, cols: number, rows: number) =>
    invoke<TerminalInfo>("terminal_create", { cwd, cols, rows }),
  terminalWrite: (id: string, data: string) =>
    invoke<void>("terminal_write", { id, data }),
  terminalResize: (id: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { id, cols, rows }),
  terminalClose: (id: string) => invoke<void>("terminal_close", { id }),
  terminalForeground: (id: string) =>
    invoke<TerminalForeground>("terminal_foreground", { id }),
  listDir: (workspacePath: string, relPath: string, ignore: string[], showIgnored: boolean) =>
    invoke<FileNode[]>("fs_list_dir", { workspacePath, relPath, ignore, showIgnored }),
  grantRead: (path: string) => invoke<void>("fs_grant_read", { path }),
  readFile: (path: string, maxBytes?: number) =>
    invoke<FileContent>("fs_read_file", { path, maxBytes: maxBytes ?? null }),
  /** Line additions/deletions between two arbitrary files, counted natively. */
  fsDiffStats: (leftPath: string, rightPath: string) =>
    invoke<DiffStats>("fs_diff_stats", { leftPath, rightPath }),
  readBinary: (path: string, maxBytes?: number) =>
    invoke<BinaryFile>("fs_read_binary", { path, maxBytes: maxBytes ?? null }),
  /** List a ZIP archive from its central directory (default cap 5000 entries). */
  zipList: (path: string, maxEntries?: number) =>
    invoke<ZipListing>("zip_list", { path, maxEntries: maxEntries ?? null }),
  /** Decompress one entry, stopping at maxBytes; nothing is written to disk. */
  zipReadEntry: (path: string, name: string, maxBytes: number) =>
    invoke<ZipEntryData>("zip_read_entry", { path, name, maxBytes }),
  /**
   * Save UTF-8 text to an existing file inside a registered workspace root.
   * expectedMtime makes the write optimistic: the native side returns a
   * CONFLICT: error instead of overwriting a file that changed since the read.
   */
  writeFile: (path: string, content: string, expectedMtime?: number) =>
    trackOwnWrite(
      [path],
      () =>
        invoke<WriteResult>("fs_write", {
          path,
          content,
          expectedMtime: expectedMtime ?? null,
        }).then(afterDiskChange(path)),
      (result) => {
        noteOwnWrite(path, result);
        if (result.path !== path) noteOwnWrite(result.path, result);
      },
    ),
  /**
   * mtime (ms, truncated like fs_write) and size of each path, in order; null
   * for missing, out-of-scope or non-file paths. Reads no file content.
   */
  statPaths: (paths: string[]) => invoke<(FileStat | null)[]>("fs_stat", { paths }),
  /**
   * Create an empty file or a folder inside a registered workspace. The parent
   * must exist, the target must not, and `.git` / path escapes are rejected by
   * the native side. Returns the new entry in `FileNode` shape.
   */
  createPath: (path: string, kind: "file" | "dir") =>
    trackOwnWrite(
      [path],
      () => invoke<FileNode>("fs_create", { path, kind }),
      (node) => (node.kind === "file" ? noteOwnStats([node.path]) : undefined),
    ),
  /**
   * Rename or move an entry inside any opened workspace root. Overwrites,
   * workspace roots, `.git` and escaping destinations are refused.
   */
  renamePath: (path: string, newPath: string) =>
    trackOwnWrite(
      [newPath],
      () => invoke<FileNode>("fs_rename", { path, newPath }).then(afterDiskChange(path, newPath)),
      // A rename keeps the mtime, so an open tab still matches the moved file.
      (node) => (node.kind === "file" ? noteOwnStats([node.path]) : undefined),
    ),
  /**
   * Copy a file or folder into `destination`, a folder inside an opened
   * workspace (not a full path). The copy keeps the source name unless `name`
   * overrides it, which is how the explorer resolves "name copy" conflicts.
   * Directories copy recursively (nested `.git` metadata is skipped); existing
   * target names, workspace roots, self-descendants and scope escapes are
   * refused by the native side.
   */
  copyPath: (source: string, destination: string, name?: string | null) =>
    invoke<FileNode>("fs_copy", { source, destination, name: name ?? null }),
  /** Move a file or folder to the system Trash (never a permanent delete). */
  deleteToTrash: (path: string) =>
    invoke<void>("fs_delete_to_trash", { path }).then(afterDiskChange(path)),
  /** System pasteboard snapshot at paste time: Finder file entries and raw image (text is not read). */
  osClipboardRead: () => invoke<OsClipboard>("os_clipboard_read"),
  /** changeCount and declared types only (files / image), without reading any data. */
  osClipboardPeek: () => invoke<OsClipboardPeek>("os_clipboard_peek"),
  /**
   * Copy an entry that is on the system pasteboard (or was just dropped from
   * Finder) into a workspace folder; never moves or overwrites.
   */
  osClipboardCopyFile: (source: string, destination: string, name?: string | null) =>
    invoke<FileNode>("os_clipboard_copy_file", { source, destination, name: name ?? null }),
  /** Save the pasteboard image as a new PNG file named `name` in `destination`. */
  osClipboardSaveImage: (destination: string, name: string) =>
    invoke<FileNode>("os_clipboard_save_image", { destination, name }),
  /** Put workspace entries on the system pasteboard as file URLs; returns the changeCount. */
  osClipboardWriteFiles: (paths: string[]) =>
    invoke<number | null>("os_clipboard_write_files", { paths }),
  /** Kind/name of entries from the last Finder drop (unknown paths are left out). */
  dropDescribe: (paths: string[]) => invoke<OsClipboardFile[]>("os_drop_describe", { paths }),
  /**
   * Read-only access for a file outside every workspace (its folder unless
   * sensitive). Only files from the current Finder drop, or remembered from
   * one, are granted.
   */
  grantReadDir: (path: string) => invoke<boolean>("fs_grant_read_dir", { path }),
  /** Outside files that still have a tab; every other outside grant is revoked. */
  outsideRetain: (paths: string[]) => invoke<void>("fs_outside_retain", { paths }),
  /**
   * The renderer has restored its session and listens for open requests
   * (`onOpenRequest`): returns the requests queued before (cold launch).
   */
  openRequestsReady: () => invoke<OpenRequest>("open_requests_ready"),
  /** Current system pasteboard changeCount (null without one). */
  osClipboardChangeCount: () => invoke<number | null>("os_clipboard_change_count"),
  fileIndex: (workspacePath: string, ignore: string[], limit?: number) =>
    invoke<string[]>("fs_file_index", { workspacePath, ignore, limit: limit ?? null }),
  searchText: (options: SearchOptions) => invoke<SearchResult>("search_text", { opts: options }),
  /**
   * Native Go type-checked navigation. text is the unsaved buffer of path
   * (null reads the disk), offset a UTF-16 offset into it. A newer call of the
   * same command from this window makes older ones resolve to [] / null.
   */
  goDefinition: (workspace: string, path: string, text: string | null, offset: number) =>
    invoke<GoLocation[]>("go_definition", { workspacePath: workspace, filePath: path, text, offset }),
  goHover: (workspace: string, path: string, text: string | null, offset: number) =>
    invoke<GoHover | null>("go_hover", { workspacePath: workspace, filePath: path, text, offset }),
  goImplementations: (workspace: string, path: string, text: string | null, offset: number) =>
    invoke<GoImplementation[]>("go_implementations", {
      workspacePath: workspace,
      filePath: path,
      text,
      offset,
    }),
  goReferences: (workspace: string, path: string, text: string | null, offset: number) =>
    invoke<GoReference[]>("go_references", { workspacePath: workspace, filePath: path, text, offset }),
  /** Outline symbols of a Go document from the native scanner. */
  goOutline: (path: string, text: string) => invoke<GoOutlineSymbol[]>("go_outline", { path, text }),
  /** Drop the cached Go checker of a closed workspace. */
  goXrefClose: (workspace: string) => invoke<void>("go_xref_close", { workspacePath: workspace }),
  /** Definition of the Python identifier at a UTF-16 offset; text overlays unsaved edits. */
  pyDefinition: (workspacePath: string, path: string, text: string | null, offset: number) =>
    invoke<PyDefinition>("py_definition", { workspacePath, path, text, offset }),
  /** Signature and docstring of the Python identifier at a UTF-16 offset. */
  pyHover: (workspacePath: string, path: string, text: string | null, offset: number) =>
    invoke<PyHover | null>("py_hover", { workspacePath, path, text, offset }),
  /** Outline symbols of a Python document from the native scanner. */
  pyOutline: (path: string, text: string) => invoke<PyOutlineSymbol[]>("py_outline", { path, text }),
  /** Definition of the TS/JS identifier at a UTF-16 offset; text overlays unsaved edits. */
  tsDefinition: (workspacePath: string, path: string, text: string | null, offset: number) =>
    invoke<TsDefinition>("ts_definition", { workspacePath, path, text, offset }),
  /** Declared signature and JSDoc of the TS/JS identifier at a UTF-16 offset. */
  tsHover: (workspacePath: string, path: string, text: string | null, offset: number) =>
    invoke<TsHover | null>("ts_hover", { workspacePath, path, text, offset }),
  /** Outline symbols of a TS/JS document from the native scanner. */
  tsOutline: (path: string, text: string) => invoke<TsOutlineSymbol[]>("ts_outline", { path, text }),
  /** Build a workspace's TS global index (lib.*.d.ts, @types) in the background. */
  tsPrime: (workspacePath: string) => invoke<boolean>("ts_prime", { workspacePath }),
  /** Drop a closed workspace's TS global index. */
  tsRelease: (workspacePath: string) => invoke<null>("ts_release", { workspacePath }),
  /** Definition of the Java identifier at a UTF-16 offset; text overlays unsaved edits. */
  javaDefinition: (workspacePath: string, path: string, text: string | null, offset: number) =>
    invoke<JavaDefinition>("java_definition", { workspacePath, path, text, offset }),
  /** Declared signature and Javadoc summary of the Java identifier at a UTF-16 offset. */
  javaHover: (workspacePath: string, path: string, text: string | null, offset: number) =>
    invoke<JavaHover | null>("java_hover", { workspacePath, path, text, offset }),
  /** Outline symbols of a Java document from the native scanner. */
  javaOutline: (path: string, text: string) => invoke<JavaOutlineSymbol[]>("java_outline", { path, text }),
  /** Index and parse a workspace's Java files in the background. */
  javaPrime: (workspacePath: string) => invoke<boolean>("java_prime", { workspacePath }),
  /** Drop a closed workspace's Java index. */
  javaRelease: (workspacePath: string) => invoke<null>("java_release", { workspacePath }),
  gitInfo: (workspacePath: string) => invoke<GitInfo | null>("git_info", { workspacePath }),
  /** What `git status` lists (the workspace ignore patterns are explorer-only). */
  gitStatus: (workspacePath: string) =>
    invoke<GitStatusEntry[]>("git_status", { workspacePath }),
  /** git_info + git_status from one repository open and one status walk; null outside a repository. */
  gitStatusAndInfo: (workspacePath: string) =>
    invoke<GitSnapshot | null>("git_status_and_info", { workspacePath }),
  /** HEAD text of one file and the HEAD id it was read from (live gutter baseline). */
  gitHeadText: (workspacePath: string, relPath: string) =>
    invoke<GitHeadText>("git_head_text", { workspacePath, relPath }),
  gitLog: (workspacePath: string, relPath: string | null, limit?: number) =>
    invoke<GitCommit[]>("git_log", { workspacePath, relPath, limit: limit ?? 100 }),
  gitCommitDetail: (workspacePath: string, commitId: string) =>
    invoke<GitCommitDetail>("git_commit_detail", { workspacePath, commitId }),
  gitWorktreeDiff: (workspacePath: string, relPath: string) =>
    invoke<GitDiff>("git_worktree_diff", { workspacePath, relPath }),
  /** Unstaged (index -> worktree) and staged (HEAD -> index) hunks of one file. */
  gitWorktreeHunks: (workspacePath: string, relPath: string) =>
    invoke<GitHunkSet>("git_worktree_hunks", { workspacePath, relPath }),
  /** Stage / unstage / discard one hunk; rejects with GIT_HUNK_STALE when the file moved on. */
  gitApplyHunk: (workspacePath: string, relPath: string, hunk: GitHunk, op: GitHunkOp) =>
    invoke<void>("git_apply_hunk", {
      workspacePath,
      relPath,
      side: hunk.side,
      op,
      header: hunk.header,
      body: hunk.body,
    }),
  gitCommitDiff: (workspacePath: string, commitId: string, relPath: string) =>
    invoke<GitDiff>("git_commit_diff", { workspacePath, commitId, relPath }),
  /** Read-only comparison of two revisions (head may be GIT_WORKTREE_REV). */
  gitDiffRange: (workspacePath: string, base: string, head: string, mode: GitRangeMode) =>
    invoke<GitRangeDiff>("git_diff_range", { workspacePath, base, head, mode }),
  /** One file of a range comparison; relPath is repository-relative as listed. */
  gitDiffRangeFile: (
    workspacePath: string,
    base: string,
    head: string,
    mode: GitRangeMode,
    relPath: string,
  ) => invoke<GitDiff>("git_diff_range_file", { workspacePath, base, head, mode, relPath }),
  gitFileHistory: (workspacePath: string, relPath: string, limit?: number) =>
    invoke<GitCommit[]>("git_file_history", { workspacePath, relPath, limit: limit ?? 50 }),
  /**
   * Per-line authorship. rev null blames the saved worktree file (uncommitted
   * lines have commit null); a range answers only the hunks touching it.
   * Non-ok states ("untracked", "binary", "cancelled"…) resolve, never reject.
   */
  gitBlame: (workspacePath: string, relPath: string, rev: string | null, range: GitBlameRange | null) =>
    invoke<GitBlame>("git_blame", { workspacePath, relPath, rev, range }),
  /** A file's text as it was in one commit (read-only revision tabs). */
  gitFileAt: (workspacePath: string, relPath: string, rev: string) =>
    invoke<GitFileAt>("git_file_at", { workspacePath, relPath, rev }),
  /** Where a line of `commit` was in its first parent (the version before that change). */
  gitLineBefore: (workspacePath: string, commit: string, relPath: string, line: number) =>
    invoke<GitLineBefore>("git_line_before", { workspacePath, commit, relPath, line }),
  /** Stage workspace-relative paths (files or a folder prefix). */
  gitStage: (workspacePath: string, paths: string[]) =>
    invoke<number>("git_stage", { workspacePath, paths }),
  /** Unstage workspace-relative paths, restoring their HEAD state in the index. */
  gitUnstage: (workspacePath: string, paths: string[]) =>
    invoke<number>("git_unstage", { workspacePath, paths }),
  /**
   * Restore tracked worktree changes from the index. Untracked files are only
   * deleted when the caller explicitly confirms it (includeUntracked).
   */
  gitDiscard: async (workspacePath: string, paths: string[], includeUntracked: boolean) => {
    // Restored files are Lume's write: open tabs reload, but without the
    // "changed outside" notice. Folder prefixes are expanded so every restored
    // file carries that record, whichever tab below the folder is open.
    const files = await discardOwnWriteTargets(workspacePath, paths);
    return trackOwnWrite(
      files,
      () => invoke<number>("git_discard", { workspacePath, paths, includeUntracked }),
      () => noteOwnStats(files),
    );
  },
  /** Commit the staged index and return the new HEAD commit. */
  gitCommit: (workspacePath: string, message: string) =>
    invoke<GitCommitResult>("git_commit", { workspacePath, message }),
  /** Fetch the upstream branch and fast-forward onto it when possible. */
  gitSync: (workspacePath: string) =>
    invoke<GitSyncResult>("git_sync", { workspacePath }),
  /** Replace HEAD with a new commit (git commit --amend). */
  gitAmend: (workspacePath: string, message: string, allowPublished: boolean) =>
    invoke<GitCommitResult>("git_amend", { workspacePath, message, allowPublished }),
  /**
   * Branches for the title-bar switcher (current first, capped). Local refs are
   * always loaded; remote rows are opt-in so opening the popover stays cheap in
   * repositories with thousands of remote branches. remoteCount is always
   * returned for the "Remote branches (N)" affordance.
   */
  gitBranches: (workspacePath: string, includeRemote = false) =>
    invoke<GitBranches>("git_branches", { workspacePath, includeRemote }),
  /**
   * Check out a local branch, or a remote branch through its local tracking
   * branch. Refuses when the working tree has uncommitted changes.
   */
  gitCheckout: (workspacePath: string, branchName: string) =>
    invoke<GitCheckoutResult>("git_checkout", { workspacePath, branchName }),
  /**
   * Save pasted image bytes as a new file in <doc dir>/assets/ (created on
   * demand, never overwrites: "name-2.png"…). In Tauri the bytes are the raw
   * request body and the strings travel percent-encoded in headers.
   */
  mdAssetWrite: async (docPath: string, fileName: string, bytes: Uint8Array) => {
    if (!isTauri) return invoke<MdAssetResult>("md_asset_write", { docPath, fileName, size: bytes.length });
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    return tauriInvoke<MdAssetResult>("md_asset_write", bytes, {
      headers: { "x-doc-path": encodeURIComponent(docPath), "x-file-name": encodeURIComponent(fileName) },
    });
  },
  /**
   * Link a file into a Markdown document: a workspace file is linked in place;
   * one outside (dropped or picked) is copied into assets/ only with allowCopy,
   * otherwise the call rejects with "LUME_ASSET_NEEDS_COPY".
   */
  mdAssetImport: (docPath: string, sourcePath: string, allowCopy: boolean) =>
    invoke<MdAssetResult>("md_asset_import", { docPath, sourcePath, allowCopy }),
  /** Undo of an asset insert: deletes a file this session created. */
  mdAssetRemove: (path: string) => invoke<void>("md_asset_remove", { path }),
  /** Native file picker for the Markdown image button; null when cancelled. */
  mdAssetPick: (docPath: string, title: string, imagesOnly: boolean) =>
    invoke<string | null>("md_asset_pick", { docPath, title, imagesOnly }),
};

export async function pickFolder(title = "Open folder"): Promise<string | null> {
  if (!isTauri) {
    const override = mockDialogValue("folder");
    if (override !== undefined) return override;
    const { mockPickFolder } = await loadMock();
    return mockPickFolder();
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({
    directory: true,
    multiple: false,
    title,
  });
  return typeof result === "string" ? result : null;
}

/** "Open File…" picker (⌘⇧O): one file, no directory navigation. */
export async function pickFile(title = "Open file"): Promise<string | null> {
  if (!isTauri) {
    const override = mockDialogValue("file");
    if (override !== undefined) return override;
    return MOCK_FILE_PATH;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({
    directory: false,
    multiple: false,
    title,
  });
  return typeof result === "string" ? result : null;
}

/** "Open Workspace File…" picker (⌘⌥O): a VS Code `.code-workspace` JSON file. */
export async function pickWorkspaceFile(title = "Open Workspace File"): Promise<string | null> {
  if (!isTauri) {
    const override = mockDialogValue("workspaceFile");
    if (override !== undefined) return override;
    return MOCK_WORKSPACE_FILE;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({
    directory: false,
    multiple: false,
    title,
    filters: [
      {
        name: "Workspace",
        extensions: ["code-workspace", "json"],
      },
    ],
  });
  return typeof result === "string" ? result : null;
}

/**
 * Parse a `.code-workspace` file into folder roots. The native command
 * canonicalises the spec, resolves relative `folders[].path` entries against the
 * spec directory, drops missing paths and registers nothing by itself: the store
 * calls `workspaceOpen` for every returned folder (which registers the scope).
 */
export async function readWorkspaceSpec(path: string): Promise<WorkspaceSpec> {
  if (!isTauri) {
    // The reload seam wins: the same path can be opened once and then changed on
    // disk before "Reload workspace file" re-reads it.
    const files = mockDialogValue("specFiles");
    if (files && Object.prototype.hasOwnProperty.call(files, path)) {
      const fixture = files[path];
      if (fixture === null) throw new Error("Could not read the workspace file");
      return fixture.specPath ? fixture : { ...fixture, specPath: path };
    }
    const override = mockDialogValue("workspaceSpec");
    if (override === null) throw new Error("Could not read the workspace file");
    const spec = override ?? MOCK_WORKSPACE_SPEC;
    return spec.specPath ? spec : { ...spec, specPath: path };
  }
  return invoke<WorkspaceSpec>("workspace_read_spec", { path });
}

function mockWriteSpec(
  path: string,
  folders: WorkspaceSpecFolder[],
  name: string | null,
  create: boolean,
): WorkspaceSpec {
  const existing = mockDialogValue("specFiles")?.[path];
  if (create && existing) throw new Error("The workspace file already exists");
  const state = typeof window === "undefined" ? undefined : window.__lumeMockOpen;
  if (state) {
    state.specFiles = {
      ...(state.specFiles ?? {}),
      [path]: {
        folders,
        skipped: 0,
        specPath: path,
        ...(name ? { name } : {}),
      },
    };
  }
  return { folders, skipped: 0, specPath: path, ...(name ? { name } : {}) };
}

export async function createWorkspaceSpec(
  path: string,
  folders: WorkspaceSpecFolder[],
  name: string | null,
): Promise<WorkspaceSpec> {
  if (!isTauri) return mockWriteSpec(path, folders, name, true);
  return invoke<WorkspaceSpec>("workspace_create_spec", { path, folders, name });
}

export async function updateWorkspaceSpec(
  path: string,
  folders: WorkspaceSpecFolder[],
  name: string | null,
): Promise<WorkspaceSpec> {
  if (!isTauri) return mockWriteSpec(path, folders, name, false);
  return invoke<WorkspaceSpec>("workspace_update_spec", { path, folders, name });
}

export async function pickSaveFile(title: string, defaultPath: string): Promise<string | null> {
  if (!isTauri) {
    const override = mockDialogValue("workspaceSavePath");
    if (override !== undefined) return override;
    return defaultPath;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const result = await save({
    title,
    defaultPath,
    filters: [{ name: "Workspace", extensions: ["code-workspace"] }],
  });
  return typeof result === "string" ? result : null;
}
/** Browser-mock event name for open requests (see `__lumeMockSystemOpen`). */
export const MOCK_OPEN_REQUEST_EVENT = "lume:open-request";

/**
 * Subscribe to open requests that arrive while Lume runs (Finder "Open With",
 * `open -a`, the lume command). Call `api.openRequestsReady` after this
 * resolves to collect the ones queued before. Resolves to the unsubscribe.
 */
export async function onOpenRequest(handler: (request: OpenRequest) => void): Promise<() => void> {
  if (!isTauri) {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail as Partial<OpenRequest> | null;
      if (detail && Array.isArray(detail.paths)) handler({ paths: detail.paths.map(String) });
    };
    window.addEventListener(MOCK_OPEN_REQUEST_EVENT, listener);
    return () => window.removeEventListener(MOCK_OPEN_REQUEST_EVENT, listener);
  }
  const { listen } = await import("@tauri-apps/api/event");
  return listen<OpenRequest>("lume://open-request", (event) => handler(event.payload));
}

export async function revealPath(path: string): Promise<void> {
  if (!isTauri) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

export async function openPath(path: string): Promise<void> {
  if (!isTauri) return;
  const { openPath: openWithDefault } = await import("@tauri-apps/plugin-opener");
  await openWithDefault(path);
}

export async function openExternal(url: string): Promise<void> {
  if (!isTauri) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

/** A newer release announced by latest.json (src-tauri/src/app/updater.rs UpdateInfo). */
export interface UpdateCheckResult {
  version: string;
  currentVersion: string;
  date: string | null;
  notes: string | null;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

export interface UpdateLocation {
  writable: boolean;
  /** "dmg", "translocated" or "readOnly" when not writable. */
  reason: string | null;
}

/**
 * In-app update commands. Errors are tagged strings (NETWORK:, SIGNATURE:,
 * NOT_WRITABLE:, CANCELLED, STALE:, UPDATE:).
 */
export const updater = {
  check: () => invoke<UpdateCheckResult | null>("update_check"),
  download: async (version: string, onProgress: (progress: UpdateProgress) => void): Promise<void> => {
    // The mock takes the callback itself; Tauri needs a Channel.
    if (!isTauri) return invoke<void>("update_download", { version, onProgress });
    const { Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<UpdateProgress>();
    channel.onmessage = onProgress;
    return invoke<void>("update_download", { version, onProgress: channel });
  },
  cancel: () => invoke<void>("update_cancel"),
  install: () => invoke<void>("update_install"),
  restart: () => invoke<void>("update_restart"),
  location: () => invoke<UpdateLocation>("update_location"),
};

export function fileUrl(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, "/");
  if (!isTauri) {
    const name = normalized.slice(normalized.lastIndexOf("/") + 1);
    if (name) return "/demo/" + name;
    return "";
  }
  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  // A Windows path ("C:/dir/file") goes after a slash like a POSIX one; the
  // handler drops that slash again (uri_file_path in files/protocol.rs).
  const rooted = encoded.startsWith("/") ? encoded : "/" + encoded;
  // Windows WebView2 maps custom schemes to http://<scheme>.localhost.
  const host = platform === "windows" ? "http://lume.localhost" : "lume://localhost";
  return host + rooted;
}

/** Resolves true when the text reached the clipboard; never rejects. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    textarea.remove();
    return ok;
  }
}

export function settingsTauriVersion(): string {
  return isTauri ? "tauri" : "browser";
}
