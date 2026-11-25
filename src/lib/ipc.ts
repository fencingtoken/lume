import type {
  AppSettings,
  BinaryFile,
  Language,
  FileContent,
  FileNode,
  GitBranches,
  GitCheckoutResult,
  GitCommit,
  GitCommitDetail,
  GitCommitResult,
  GitDiff,
  GitInfo,
  GitStatusEntry,
  GoFindSymbolsOptions,
  GoImportResolution,
  GoPackageEntry,
  GoSymbolHit,
  PyFindSymbolsOptions,
  PyImportResolution,
  PyNameResolution,
  PySymbolHit,
  PersistedState,
  SearchOptions,
  SearchResult,
  TerminalInfo,
  Workspace,
  WriteResult,
  ZipEntryData,
  ZipListing,
} from "@/types";
import { isTauri, platform } from "./platform";
import { invalidatePrefetchedFile } from "./filePrefetch";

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
  terminalCreate: (cwd: string | null, cols: number, rows: number) =>
    invoke<TerminalInfo>("terminal_create", { cwd, cols, rows }),
  terminalWrite: (id: string, data: string) =>
    invoke<void>("terminal_write", { id, data }),
  terminalResize: (id: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { id, cols, rows }),
  terminalClose: (id: string) => invoke<void>("terminal_close", { id }),
  listDir: (workspacePath: string, relPath: string, ignore: string[], showIgnored: boolean) =>
    invoke<FileNode[]>("fs_list_dir", { workspacePath, relPath, ignore, showIgnored }),
  grantRead: (path: string) => invoke<void>("fs_grant_read", { path }),
  readFile: (path: string, maxBytes?: number) =>
    invoke<FileContent>("fs_read_file", { path, maxBytes: maxBytes ?? null }),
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
    invoke<WriteResult>("fs_write", {
      path,
      content,
      expectedMtime: expectedMtime ?? null,
    }).then(afterDiskChange(path)),
  /**
   * Create an empty file or a folder inside a registered workspace. The parent
   * must exist, the target must not, and `.git` / path escapes are rejected by
   * the native side. Returns the new entry in `FileNode` shape.
   */
  createPath: (path: string, kind: "file" | "dir") =>
    invoke<FileNode>("fs_create", { path, kind }),
  /**
   * Rename or move an entry inside any opened workspace root. Overwrites,
   * workspace roots, `.git` and escaping destinations are refused.
   */
  renamePath: (path: string, newPath: string) =>
    invoke<FileNode>("fs_rename", { path, newPath }).then(afterDiskChange(path, newPath)),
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
  fileIndex: (workspacePath: string, ignore: string[], limit?: number) =>
    invoke<string[]>("fs_file_index", { workspacePath, ignore, limit: limit ?? null }),
  searchText: (options: SearchOptions) => invoke<SearchResult>("search_text", { opts: options }),
  goResolveImport: (workspacePath: string, filePath: string, importPath: string) =>
    invoke<GoImportResolution>("go_resolve_import", { workspacePath, filePath, importPath }),
  goFindSymbols: (
    dir: string,
    name: string,
    includeMethods = true,
    options: GoFindSymbolsOptions = {},
  ) =>
    invoke<GoSymbolHit[]>("go_find_symbols", {
      dir,
      name,
      includeMethods,
      owner: options.owner ?? null,
      includeTests: options.includeTests ?? null,
    }),
  /** Best file to open for a Go package directory, or null when it has no Go source. */
  goPackageEntry: (dir: string) => invoke<GoPackageEntry | null>("go_package_entry", { dir }),
  /**
   * Resolve a package qualifier (import alias or package clause name) as seen
   * from one Go file on disk, e.g. "http" in a dependency file. Null when no
   * import of that file provides the qualifier.
   */
  goResolveQualifier: (workspacePath: string, filePath: string, qualifier: string) =>
    invoke<GoImportResolution | null>("go_resolve_qualifier", { workspacePath, filePath, qualifier }),
  pyResolveImport: (workspacePath: string, filePath: string, module: string, level: number) =>
    invoke<PyImportResolution>("py_resolve_import", {
      workspacePath,
      filePath,
      module,
      level,
    }),
  pyFindSymbols: (path: string, name: string, options: PyFindSymbolsOptions = {}) =>
    invoke<PySymbolHit[]>("py_find_symbols", { path, name, owner: options.owner ?? null }),
  /**
   * Resolve a top-level name as seen from one Python file on disk: its own
   * definition, or what an import binds it to (following package re-exports).
   */
  pyResolveName: (workspacePath: string, filePath: string, name: string) =>
    invoke<PyNameResolution>("py_resolve_name", { workspacePath, filePath, name }),
  gitInfo: (workspacePath: string) => invoke<GitInfo | null>("git_info", { workspacePath }),
  gitStatus: (workspacePath: string, ignore: string[]) =>
    invoke<GitStatusEntry[]>("git_status", { workspacePath, ignore }),
  gitLog: (workspacePath: string, relPath: string | null, limit?: number) =>
    invoke<GitCommit[]>("git_log", { workspacePath, relPath, limit: limit ?? 100 }),
  gitCommitDetail: (workspacePath: string, commitId: string) =>
    invoke<GitCommitDetail>("git_commit_detail", { workspacePath, commitId }),
  gitWorktreeDiff: (workspacePath: string, relPath: string) =>
    invoke<GitDiff>("git_worktree_diff", { workspacePath, relPath }),
  gitCommitDiff: (workspacePath: string, commitId: string, relPath: string) =>
    invoke<GitDiff>("git_commit_diff", { workspacePath, commitId, relPath }),
  gitFileHistory: (workspacePath: string, relPath: string, limit?: number) =>
    invoke<GitCommit[]>("git_file_history", { workspacePath, relPath, limit: limit ?? 50 }),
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
  gitDiscard: (workspacePath: string, paths: string[], includeUntracked: boolean) =>
    invoke<number>("git_discard", { workspacePath, paths, includeUntracked }),
  /** Commit the staged index and return the new HEAD commit. */
  gitCommit: (workspacePath: string, message: string) =>
    invoke<GitCommitResult>("git_commit", { workspacePath, message }),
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
  // Windows WebView2 maps custom schemes to http://<scheme>.localhost.
  const host = platform === "windows" ? "http://lume.localhost" : "lume://localhost";
  return host + encoded;
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }
}

export function settingsTauriVersion(): string {
  return isTauri ? "tauri" : "browser";
}
