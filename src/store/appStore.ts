import { create } from "zustand";
import type {
  AppSettings,
  FileNode,
  FileOpNotice,
  FsChangeEvent,
  GitCommitResult,
  GitInfo,
  GitStatusEntry,
  PersistedSession,
  PersistedState,
  SidebarView,
  Tab,
  TabTarget,
  Workspace,
  WorkspaceKind,
  WorkspaceManageNotice,
  WorkspaceNotice,
  WorkspaceRoot,
} from "@/types";
import { api, pickFile, pickFolder, pickWorkspaceFile, readWorkspaceSpec } from "@/lib/ipc";
import { translate } from "@/i18n";
import { DEFAULT_SESSION, DEFAULT_SETTINGS } from "@/lib/defaults";
import { baseName, dirName, normalizeSlashes, relativePath } from "@/lib/path";

interface OpenFileOptions {
  line?: number;
  preview?: boolean;
  workspaceId?: string;
}

interface AppState {
  hydrated: boolean;
  bootError: string | null;
  workspaceError: string | null;
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  tabs: Tab[];
  activeTabId: string | null;
  activeTabByWorkspace: Record<string, string>;
  expanded: Record<string, string[]>;
  reading: Record<string, number>;
  settings: AppSettings;
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  terminalOpen: boolean;
  paletteOpen: boolean;
  quickOpenOpen: boolean;
  settingsOpen: boolean;
  shortcutsOpen: boolean;
  welcomeOpen: boolean;
  /** Translated-by-the-shell notice for multi-folder / workspace-file opens. */
  notice: WorkspaceNotice | null;
  /** Feedback for add-root / remove-root / reload-spec actions of a group. */
  workspaceManage: WorkspaceManageNotice | null;
  /** Primary root's git info, keyed by workspace id (branch chip, status bar). */
  gitInfo: Record<string, GitInfo | null>;
  /** Merged per-root status, keyed by workspace id (change counts, dirty dot). */
  gitStatus: Record<string, GitStatusEntry[]>;
  /** Per-root git info, keyed by root id (a root id is its canonical path). */
  rootGitInfo: Record<string, GitInfo | null>;
  /** Per-root status entries, keyed by root id. Multi-root panes read this. */
  rootGitStatus: Record<string, GitStatusEntry[]>;
  gitVersion: number;
  refreshToken: number;
  searchFocusToken: number;
  /** Monotonic per-workspace filesystem revision; tree/index reload when it changes. */
  fsRevision: Record<string, number>;
  /** Last time an external change was observed for a workspace (ms epoch). */
  fsChangedAt: Record<string, number>;
  /** Workspace-relative paths from the last batch, for debugging and stale hints. */
  fsChangedPaths: Record<string, string[]>;
  /** Timestamp of the last "File updated" toast; null when nothing is showing. */
  fsNotice: number | null;
  /**
   * In-memory unsaved editor drafts, keyed by tab id. Switching tabs unmounts the
   * viewer, so the draft is what lets an edit survive a tab switch. Never persisted.
   */
  drafts: Record<string, string>;

  init: () => Promise<void>;
  addWorkspace: (path: string) => Promise<Workspace | null>;
  addWorkspaceInteractive: () => Promise<void>;
  /** ⌘⇧O: system file picker → standalone workspace + tab (no tree/readme/git). */
  openFileInteractive: () => Promise<void>;
  /** Open a known file path as (or reuse) a standalone file workspace. */
  openStandaloneFile: (path: string) => Promise<void>;
  /** ⌘⌥O: parse a .code-workspace file and open ONE multi-root workspace group. */
  openWorkspaceFileInteractive: () => Promise<void>;
  /** Add another folder as a root of an open `.code-workspace` group. */
  addRootToWorkspace: (workspaceId: string) => Promise<void>;
  /**
   * Remove one root from a group. The folder and its files stay on disk; the
   * tabs that lived under it are closed and its scope is released when no other
   * workspace still references it. Removing the last root closes the group.
   */
  removeRootFromWorkspace: (workspaceId: string, rootId: string) => Promise<void>;
  /** Re-read the `.code-workspace` file and apply added / removed folders. */
  reloadWorkspaceSpec: (workspaceId: string) => Promise<void>;
  dismissWorkspaceManage: () => void;
  dismissNotice: () => void;
  removeWorkspace: (id: string) => void;
  selectWorkspace: (id: string) => void;
  openFile: (path: string, options?: OpenFileOptions) => void;
  openDiff: (path: string, status: GitStatusEntry["status"], commitId?: string, workspaceId?: string) => void;
  openCommit: (commitId: string, options?: { workspaceId?: string; rootPath?: string }) => void;
  closeTab: (id: string) => void;
  closeOtherTabs: (id: string) => void;
  /** Mark a tab dirty / clean. No-op when the flag already matches. */
  setTabDirty: (tabId: string, dirty: boolean) => void;
  /** Clear the dirty flag and remember the mtime of the saved version. */
  markTabSaved: (tabId: string, mtime: number) => void;
  /** Ask the active editor for a tab to save (increments saveToken). */
  requestSave: (tabId: string) => void;
  /** Ask every dirty text tab in the active workspace to save. */
  requestSaveAll: () => void;
  /** Flag (or clear) an on-disk change on a tab that has unsaved edits. */
  setTabExternalChange: (tabId: string, externalChange: boolean) => void;
  /** Keep the latest unsaved editor text so a tab switch cannot lose it. */
  setTabDraft: (tabId: string, text: string) => void;
  clearTabDraft: (tabId: string) => void;
  closeAllTabs: () => void;
  activateTab: (id: string) => void;
  pinTab: (id: string) => void;
  reorderTab: (id: string, toIndex: number) => void;
  updateSettings: (patch: Partial<AppSettings>) => void;
  resetSettings: () => void;
  setSidebarView: (view: SidebarView) => void;
  toggleSidebar: () => void;
  setOutlineOpen: (open: boolean) => void;
  toggleOutline: () => void;
  setTerminalOpen: (open: boolean) => void;
  toggleTerminal: () => void;
  setPaletteOpen: (open: boolean) => void;
  setQuickOpenOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
  setWelcomeOpen: (open: boolean) => void;
  refreshGit: (workspaceId?: string) => Promise<void>;
  /** Stage workspace-relative paths for the active (or given) git root. */
  stageGit: (paths: string[], options?: GitWriteOptions) => Promise<void>;
  /** Move paths out of the index; worktree content is untouched. */
  unstageGit: (paths: string[], options?: GitWriteOptions) => Promise<void>;
  /** Restore tracked changes / delete confirmed untracked files, then refresh. */
  discardGit: (paths: string[], includeUntracked: boolean, options?: GitWriteOptions) => Promise<void>;
  /** Commit the staged index and refresh status + history. */
  commitGit: (message: string, options?: GitWriteOptions) => Promise<GitCommitResult>;
  refreshWorkspace: () => void;
  setExpanded: (workspaceId: string, paths: string[]) => void;
  setReading: (key: string, value: number) => void;
  getActiveWorkspace: () => Workspace | null;
  setWorkspaceError: (message: string | null) => void;
  applyFsChange: (event: FsChangeEvent) => void;
  dismissFsNotice: () => void;
  /** Create an empty file at `parentPath/name` (scoped, no overwrite). */
  createFile: (parentPath: string, name: string, options?: FileOpOptions) => Promise<FileNode>;
  /** Create a folder at `parentPath/name` (scoped, no overwrite). */
  createFolder: (parentPath: string, name: string, options?: FileOpOptions) => Promise<FileNode>;
  /**
   * Rename or move a file/folder. Open file tabs (and nested descendants) are
   * remapped to the new path, keeping id, active and pinned state; reading
   * positions and drafts follow the tab id.
   */
  renamePath: (path: string, newPath: string, options?: FileOpOptions) => Promise<FileNode>;
  /** Move an entry into `destinationDir`, keeping its name. */
  movePath: (path: string, destinationDir: string, options?: FileOpOptions) => Promise<FileNode>;
  /** Move a file/folder to the system Trash and close the tabs it owned. */
  deletePath: (path: string, options?: FileOpOptions) => Promise<void>;
  /** Last create/rename/move/trash notice, rendered by the explorer. */
  fileOpNotice: FileOpNotice | null;
  dismissFileOpNotice: () => void;
  persistNow: (force?: boolean) => Promise<void>;
}

/** Optional routing for an explorer file operation (multi-root needs the group id). */
export interface FileOpOptions {
  workspaceId?: string;
}

const emptySession = (): PersistedSession => ({ ...DEFAULT_SESSION, tabs: [], activeTabByWorkspace: {}, expanded: {}, reading: {} });

function sanitizeSettings(settings: AppSettings): AppSettings {
  const themes = ["system", "paper", "linen", "ink", "slate"];
  const fonts = ["jetbrains", "system-mono", "menlo"];
  const clamp = (value: unknown, min: number, max: number, fallback: number) => {
    const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
  };
  return {
    ...settings,
    theme: themes.includes(settings.theme) ? settings.theme : DEFAULT_SETTINGS.theme,
    language: settings.language === "en" ? "en" : "zh",
    codeFontSize: clamp(settings.codeFontSize, 11, 20, DEFAULT_SETTINGS.codeFontSize),
    docFontSize: clamp(settings.docFontSize, 13, 22, DEFAULT_SETTINGS.docFontSize),
    codeFontFamily: fonts.includes(settings.codeFontFamily) ? settings.codeFontFamily : DEFAULT_SETTINGS.codeFontFamily,
    docWidth:
      settings.docWidth === "wide" || settings.docWidth === "full" ? settings.docWidth : "narrow",
    materialOpacity:
      typeof settings.materialOpacity === "number" && Number.isFinite(settings.materialOpacity)
        ? Math.min(1, Math.max(0.45, settings.materialOpacity))
        : DEFAULT_SETTINGS.materialOpacity,
    tabBarMode: settings.tabBarMode === "wrap" ? "wrap" : "scroll",
    sidebarWidth: clamp(settings.sidebarWidth, 220, 460, DEFAULT_SETTINGS.sidebarWidth),
    outlineWidth: clamp(settings.outlineWidth, 180, 360, DEFAULT_SETTINGS.outlineWidth),
    ignorePatterns: Array.isArray(settings.ignorePatterns)
      ? settings.ignorePatterns.filter((pattern): pattern is string => typeof pattern === "string")
      : DEFAULT_SETTINGS.ignorePatterns,
    editableText:
      typeof settings.editableText === "boolean" ? settings.editableText : DEFAULT_SETTINGS.editableText,
  };
}

let persistTimer: number | null = null;
let persistPending = false;
let saveChain: Promise<void> = Promise.resolve();
const gitRequests: Record<string, number> = {};

function schedulePersist(): void {
  persistPending = true;
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    void useAppStore.getState().persistNow();
  }, 700);
}

function tabIdFor(target: TabTarget): string {
  if (target.kind === "file") return "file:" + target.path;
  if (target.kind === "commit") {
    // Two roots of one workspace can both contain the same commit id, so a
    // multi-root commit tab is keyed by its root as well.
    return "commit:" + (target.rootPath ? target.rootPath + ":" : "") + target.commitId;
  }
  return "diff:" + (target.commitId ?? "wt") + ":" + target.path;
}

function buildTab(workspaceId: string, target: TabTarget, pinned: boolean, preview: boolean): Tab {
  const path = target.kind === "file" ? target.path : target.kind === "git-diff" ? target.path : "";
  return {
    id: tabIdFor(target),
    workspaceId,
    target,
    title: target.kind === "commit" ? target.commitId.slice(0, 7) : baseName(path),
    subtitle:
      target.kind === "commit"
        ? "Commit"
        : target.kind === "git-diff"
          ? "Diff · " + dirName(target.relPath)
          : dirName(target.relPath) === target.relPath
            ? ""
            : dirName(target.relPath),
    preview,
    pinned,
    revealToken: 0,
  };
}

/**
 * The folder roots of a workspace. Folder workspaces have exactly one root
 * (themselves); multi-root groups have the list parsed from their spec. Sessions
 * persisted before multi-root existed have no `roots` and are derived here.
 * Standalone file workspaces own no tree root: they are handled separately
 * because only their `entryFile` belongs to them.
 */
export function rootsOf(workspace: Workspace): WorkspaceRoot[] {
  if (workspace.kind === "file") return [];
  if (Array.isArray(workspace.roots) && workspace.roots.length > 0) return workspace.roots;
  return [
    {
      id: workspace.id || workspace.path,
      path: workspace.path,
      name: workspace.name,
      isGit: workspace.isGit,
      gitBranch: workspace.gitBranch ?? null,
      gitRoot: workspace.gitRoot ?? null,
      available: workspace.available !== false,
    },
  ];
}

/** True for a `.code-workspace` group (even when it currently has one usable root). */
export function isWorkspaceGroup(workspace: Workspace | null | undefined): boolean {
  return workspace?.kind === "workspace";
}

/** Expansion state is stored per workspace, and per root for multi-root groups. */
export function expandedStateKey(workspaceId: string, rootId?: string | null): string {
  return rootId ? workspaceId + "\u0000" + rootId : workspaceId;
}

function rootForPath(workspace: Workspace, path: string): WorkspaceRoot | null {
  let best: WorkspaceRoot | null = null;
  for (const root of rootsOf(workspace)) {
    if (path === root.path || path.startsWith(root.path + "/")) {
      if (!best || root.path.length > best.path.length) best = root;
    }
  }
  return best;
}

/** Root that owns `path`; falls back to the workspace path for standalone files. */
export function rootPathForFile(workspace: Workspace, path: string): string {
  return rootForPath(workspace, path)?.path ?? workspace.path;
}

/** Optional routing for a git write action in a multi-root workspace. */
export interface GitWriteOptions {
  workspaceId?: string;
  /** Absolute folder root the paths are relative to (defaults to the first root). */
  rootPath?: string;
}

/** Workspace + root a git write action should target. */
function gitWriteTarget(
  state: Pick<AppState, "activeWorkspaceId" | "workspaces">,
  options?: GitWriteOptions,
): { workspace: Workspace; rootPath: string } | null {
  const workspaceId = options?.workspaceId ?? state.activeWorkspaceId;
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  if (!workspace) return null;
  const roots = rootsOf(workspace).filter((root) => root.available !== false);
  const rootPath =
    options?.rootPath ?? roots.find((root) => root.isGit)?.path ?? workspace.path;
  return { workspace, rootPath };
}

interface PathOwner {
  workspace: Workspace;
  rootPath: string;
  relPath: string;
}

function pathOwnerIn(workspace: Workspace, path: string): PathOwner | null {
  if (workspace.kind === "file") {
    if (workspace.entryFile !== path) return null;
    return { workspace, rootPath: workspace.path, relPath: baseName(path) };
  }
  const root = rootForPath(workspace, path);
  if (!root) return null;
  return { workspace, rootPath: root.path, relPath: relativePath(root.path, path) };
}

/**
 * Resolve which workspace (and which root inside it) owns a file path. Prefers
 * the requested workspace, then the deepest matching root, so a nested folder
 * workspace wins over an enclosing multi-root workspace.
 */
function resolvePathOwner(
  workspaces: Workspace[],
  path: string,
  preferredId?: string | null,
): PathOwner | null {
  if (preferredId) {
    const preferred = workspaces.find((workspace) => workspace.id === preferredId);
    if (preferred) {
      const owner = pathOwnerIn(preferred, path);
      if (owner) return owner;
    }
  }
  let best: PathOwner | null = null;
  for (const workspace of workspaces) {
    const owner = pathOwnerIn(workspace, path);
    if (!owner) continue;
    if (!best || owner.rootPath.length > best.rootPath.length) best = owner;
  }
  return best;
}

function rootFromInfo(
  info: Pick<Workspace, "id" | "path" | "name" | "isGit" | "gitBranch" | "gitRoot">,
  nameOverride?: string,
): WorkspaceRoot {
  return {
    id: info.id || info.path,
    path: info.path,
    name: nameOverride?.trim() || info.name,
    isGit: info.isGit,
    gitBranch: info.gitBranch ?? null,
    gitRoot: info.gitRoot ?? null,
    available: true,
  };
}

function findReadme(paths: string[]): string | null {
  const candidates = ["README.md", "readme.md", "Readme.md", "README.markdown", "docs/README.md", "docs/readme.md"];
  for (const candidate of candidates) {
    if (paths.includes(candidate)) return candidate;
  }
  return null;
}

/** Paths from persisted state and native dialogs can differ only by a trailing slash. */
function pathKey(path: string): string {
  return normalizeSlashes(path).replace(/\/+$/, "");
}

/**
 * Confirm discarding unsaved edits. Closing a tab (or quitting) is the only
 * moment Lume throws local work away, so it always asks first.
 */
function confirmDiscardTabs(tabs: Tab[]): boolean {
  const dirty = tabs.filter((tab) => tab.dirty);
  if (dirty.length === 0) return true;
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  const language = useAppStore.getState().settings.language;
  const message =
    dirty.length === 1
      ? translate(language, "edit.unsavedClose", { name: dirty[0].title })
      : translate(language, "edit.unsavedCloseMany", { count: dirty.length });
  return window.confirm(message);
}

/** Drop drafts for tabs that are gone so unsaved text never leaks or grows forever. */
function withoutDrafts(drafts: Record<string, string>, ids: Iterable<string>): Record<string, string> {
  let next: Record<string, string> | null = null;
  for (const id of ids) {
    if (!(id in drafts)) continue;
    if (!next) next = { ...drafts };
    delete next[id];
  }
  return next ?? drafts;
}

function isStandaloneWorkspace(workspace: Workspace): boolean {
  return workspace.kind === "file" && typeof workspace.entryFile === "string" && workspace.entryFile.length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A standalone file keeps its parent folder as `path` (that is what
 * `workspace_open` registered as the read scope) and stores the file itself in
 * `entryFile`. The id is derived from the canonical file path so reopening the
 * same file reuses the existing entry instead of growing the switcher.
 */
function standaloneWorkspace(info: Workspace, filePath: string): Workspace {
  const parent = pathKey(info.path || dirName(filePath));
  const entryFile = parent + "/" + baseName(filePath);
  const now = Date.now();
  return {
    id: "file:" + entryFile,
    name: baseName(filePath) || info.name,
    path: parent,
    isGit: false,
    gitBranch: null,
    gitRoot: null,
    addedAt: now,
    lastOpenedAt: now,
    ignore: [],
    available: true,
    kind: "file",
    entryFile,
  };
}

function makeFolderWorkspace(info: Workspace): Workspace {
  const now = Date.now();
  const workspace: Workspace = {
    ...info,
    kind: "folder" as WorkspaceKind,
    entryFile: undefined,
    addedAt: now,
    lastOpenedAt: now,
    ignore: [],
  };
  return { ...workspace, roots: [rootFromInfo(workspace, info.name)] };
}


type StoreSet = (
  partial: Partial<AppState> | ((state: AppState) => Partial<AppState>),
) => void;
type StoreGet = () => AppState;

/** True when `path` is `base` or one of its descendants. */
function isSameOrInside(path: string, base: string): boolean {
  return path === base || path.startsWith(base + "/");
}

function joinChildPath(parent: string, name: string): string {
  return parent.replace(/\/+$/, "") + "/" + name;
}

/** Workspace + root that owns an existing path (file, folder or root itself). */
function fileOpTarget(
  state: AppState,
  path: string,
  preferredId?: string,
): { workspace: Workspace; rootPath: string } {
  const owner = resolvePathOwner(state.workspaces, path, preferredId ?? state.activeWorkspaceId);
  if (owner) return { workspace: owner.workspace, rootPath: owner.rootPath };
  const workspace =
    state.workspaces.find((item) => item.id === (preferredId ?? state.activeWorkspaceId)) ??
    state.workspaces.find((item) => isSameOrInside(path, item.path));
  if (!workspace) throw new Error("No workspace is open");
  return { workspace, rootPath: rootPathForFile(workspace, path) };
}

function expansionKeyFor(workspace: Workspace, rootId: string): string {
  return expandedStateKey(workspace.id, workspace.kind === "workspace" ? rootId : undefined);
}

/** Add `absPath` to the expansion state of its workspace root (never the root row). */
function expandPathIn(
  expanded: Record<string, string[]>,
  workspace: Workspace,
  absPath: string,
): Record<string, string[]> {
  for (const root of rootsOf(workspace)) {
    if (!isSameOrInside(absPath, root.path)) continue;
    const rel = relativePath(root.path, absPath);
    if (!rel) return expanded;
    const key = expansionKeyFor(workspace, root.id);
    const current = expanded[key] ?? [];
    if (current.includes(rel)) return expanded;
    return { ...expanded, [key]: [...current, rel] };
  }
  return expanded;
}

/** Rewrite expanded folder paths after a rename/move of `oldPath` → `newPath`. */
function remapExpandedPaths(
  expanded: Record<string, string[]>,
  workspaces: Workspace[],
  oldPath: string,
  newPath: string,
): Record<string, string[]> {
  let next: Record<string, string[]> | null = null;
  for (const workspace of workspaces) {
    for (const root of rootsOf(workspace)) {
      if (!isSameOrInside(oldPath, root.path) || !isSameOrInside(newPath, root.path)) continue;
      const oldRel = relativePath(root.path, oldPath);
      if (!oldRel) continue;
      const newRel = relativePath(root.path, newPath);
      const key = expansionKeyFor(workspace, root.id);
      const paths = (next ?? expanded)[key];
      if (!paths || paths.length === 0) continue;
      let changed = false;
      const remapped = paths.map((entry) => {
        if (!isSameOrInside(entry, oldRel)) return entry;
        changed = true;
        return newRel + entry.slice(oldRel.length);
      });
      if (!changed) continue;
      if (!next) next = { ...expanded };
      next[key] = Array.from(new Set(remapped)).sort();
    }
  }
  return next ?? expanded;
}

/** Drop expanded folder paths below a deleted folder. */
function pruneExpandedPaths(
  expanded: Record<string, string[]>,
  workspaces: Workspace[],
  deletedPath: string,
): Record<string, string[]> {
  let next: Record<string, string[]> | null = null;
  for (const workspace of workspaces) {
    for (const root of rootsOf(workspace)) {
      if (!isSameOrInside(deletedPath, root.path)) continue;
      const rel = relativePath(root.path, deletedPath);
      if (!rel) continue;
      const key = expansionKeyFor(workspace, root.id);
      const paths = (next ?? expanded)[key];
      if (!paths) continue;
      const filtered = paths.filter((entry) => !isSameOrInside(entry, rel));
      if (filtered.length === paths.length) continue;
      if (!next) next = { ...expanded };
      next[key] = filtered;
    }
  }
  return next ?? expanded;
}

function bumpWorkspaceRevision(
  state: Pick<AppState, "fsRevision" | "refreshToken">,
  workspaceId: string,
): { fsRevision: Record<string, number>; refreshToken: number } {
  return {
    fsRevision: { ...state.fsRevision, [workspaceId]: (state.fsRevision[workspaceId] ?? 0) + 1 },
    refreshToken: state.refreshToken + 1,
  };
}

/** Create an empty file or folder, expand its parent and tell the UI. */
async function createEntry(
  get: StoreGet,
  set: StoreSet,
  kind: "file" | "dir",
  parentPath: string,
  name: string,
  options?: FileOpOptions,
): Promise<FileNode> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("EMPTY_NAME");
  const before = get();
  const target = fileOpTarget(before, parentPath, options?.workspaceId);
  const path = joinChildPath(parentPath, trimmed);
  const node = await api.createPath(path, kind);
  set((state) => {
    const workspace =
      state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
    return {
      expanded: expandPathIn(state.expanded, workspace, parentPath),
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: { kind: "created", name: node.name, path: node.path },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  schedulePersist();
  return node;
}

/** Rename or move an entry, remapping open tabs, drafts, reading offsets and expansion. */
async function renameEntry(
  get: StoreGet,
  set: StoreSet,
  path: string,
  newPath: string,
  options?: FileOpOptions,
): Promise<FileNode> {
  const before = get();
  const target = fileOpTarget(before, path, options?.workspaceId);
  const node = await api.renamePath(path, newPath);
  set((state) => {
    const mapping = new Map<string, string>();
    const tabs = state.tabs.map((tab) => {
      if (tab.target.kind !== "file" || !isSameOrInside(tab.target.path, path)) return tab;
      const nextPath = node.path + tab.target.path.slice(path.length);
      const workspace = state.workspaces.find((item) => item.id === tab.workspaceId);
      const relPath = workspace
        ? relativePath(rootPathForFile(workspace, nextPath), nextPath)
        : tab.target.relPath;
      const nextId = "file:" + nextPath;
      mapping.set(tab.id, nextId);
      return {
        ...tab,
        id: nextId,
        target: { ...tab.target, path: nextPath, relPath },
        title: baseName(nextPath),
        subtitle: dirName(relPath) === relPath ? "" : dirName(relPath),
      };
    });

    let activeTabId = state.activeTabId;
    if (activeTabId && mapping.has(activeTabId)) activeTabId = mapping.get(activeTabId) ?? activeTabId;
    let activeTabByWorkspace = state.activeTabByWorkspace;
    for (const [workspaceId, tabId] of Object.entries(state.activeTabByWorkspace)) {
      const remapped = mapping.get(tabId);
      if (!remapped) continue;
      if (activeTabByWorkspace === state.activeTabByWorkspace) {
        activeTabByWorkspace = { ...state.activeTabByWorkspace };
      }
      activeTabByWorkspace[workspaceId] = remapped;
    }

    let drafts = state.drafts;
    for (const [tabId, text] of Object.entries(state.drafts)) {
      const remapped = mapping.get(tabId);
      if (!remapped) continue;
      if (drafts === state.drafts) drafts = { ...state.drafts };
      delete drafts[tabId];
      drafts[remapped] = text;
    }

    let reading = state.reading;
    for (const [key, offset] of Object.entries(state.reading)) {
      if (!key.startsWith("reading:")) continue;
      const remapped = mapping.get(key.slice("reading:".length));
      if (!remapped) continue;
      if (reading === state.reading) reading = { ...state.reading };
      delete reading[key];
      reading["reading:" + remapped] = offset;
    }

    const workspace =
      state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
    const expanded = expandPathIn(
      remapExpandedPaths(state.expanded, state.workspaces, path, node.path),
      workspace,
      dirName(node.path),
    );
    return {
      tabs,
      activeTabId,
      activeTabByWorkspace,
      drafts,
      reading,
      expanded,
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: {
        kind: dirName(path) === dirName(node.path) ? "renamed" : "moved",
        name: node.name,
        path: node.path,
      },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  schedulePersist();
  return node;
}

/** Move an entry to the system Trash and close every tab that lived below it. */
async function deleteEntry(
  get: StoreGet,
  set: StoreSet,
  path: string,
  options?: FileOpOptions,
): Promise<void> {
  const before = get();
  const target = fileOpTarget(before, path, options?.workspaceId);
  await api.deleteToTrash(path);
  const name = baseName(path);
  set((state) => {
    const doomed = state.tabs.filter(
      (tab) => tab.target.kind === "file" && isSameOrInside(tab.target.path, path),
    );
    const doomedIds = new Set(doomed.map((tab) => tab.id));
    const tabs = state.tabs.filter((tab) => !doomedIds.has(tab.id));

    let activeTabId = state.activeTabId;
    let activeTabByWorkspace = state.activeTabByWorkspace;
    if (activeTabId && doomedIds.has(activeTabId)) {
      const closing = state.tabs.find((tab) => tab.id === activeTabId);
      if (closing) {
        const workspaceTabs = state.tabs.filter((tab) => tab.workspaceId === closing.workspaceId);
        const index = workspaceTabs.findIndex((tab) => tab.id === closing.id);
        const candidates = workspaceTabs.filter((tab) => !doomedIds.has(tab.id));
        const next =
          candidates.find((tab) => workspaceTabs.indexOf(tab) > index) ??
          [...candidates].reverse().find((tab) => workspaceTabs.indexOf(tab) < index) ??
          null;
        activeTabId = next?.id ?? null;
      } else {
        activeTabId = null;
      }
    }
    for (const [workspaceId, tabId] of Object.entries(state.activeTabByWorkspace)) {
      if (!doomedIds.has(tabId)) continue;
      if (activeTabByWorkspace === state.activeTabByWorkspace) {
        activeTabByWorkspace = { ...state.activeTabByWorkspace };
      }
      const remaining = tabs.find((tab) => tab.workspaceId === workspaceId);
      if (remaining) activeTabByWorkspace[workspaceId] = remaining.id;
      else delete activeTabByWorkspace[workspaceId];
    }

    let reading = state.reading;
    for (const id of doomedIds) {
      const key = "reading:" + id;
      if (!(key in state.reading)) continue;
      if (reading === state.reading) reading = { ...state.reading };
      delete reading[key];
    }

    const workspace =
      state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
    return {
      tabs,
      activeTabId,
      activeTabByWorkspace,
      drafts: withoutDrafts(state.drafts, doomedIds),
      reading,
      expanded: pruneExpandedPaths(state.expanded, state.workspaces, path),
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: { kind: "trashed", name, path },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  schedulePersist();
}

/**
 * Release native read scopes for roots that left a group. A path is only
 * unregistered when no other open workspace still references it (another
 * group's root, a folder workspace or the parent folder of a standalone file).
 */
function releaseWorkspaceScopes(
  workspaces: Workspace[],
  paths: string[],
  ignoreWorkspaceId?: string,
): void {
  const closing = new Set(paths.map(pathKey).filter(Boolean));
  if (closing.size === 0) return;
  const stillUsed = new Set<string>();
  for (const workspace of workspaces) {
    const ignored = workspace.id === ignoreWorkspaceId;
    if (!ignored) {
      const key = pathKey(workspace.path);
      if (key) stillUsed.add(key);
    }
    for (const root of rootsOf(workspace)) {
      const key = pathKey(root.path);
      if (!key) continue;
      if (ignored && closing.has(key)) continue;
      stillUsed.add(key);
    }
  }
  for (const path of closing) {
    if (stillUsed.has(path)) continue;
    void api.workspaceClose(path).catch(() => undefined);
  }
}

/** True when the content a tab shows lives inside `rootPath`. */
function tabLivesUnderRoot(tab: Tab, rootPath: string): boolean {
  const root = pathKey(rootPath);
  const under = (path: string | undefined): boolean => {
    if (!path) return false;
    const key = pathKey(path);
    return key === root || key.startsWith(root + "/");
  };
  if (tab.target.kind === "file" || tab.target.kind === "git-diff") return under(tab.target.path);
  // A commit tab without a remembered root cannot be attributed: keep it.
  if (tab.target.kind === "commit") return under(tab.target.rootPath);
  return false;
}

interface RootTabCleanup {
  tabs: Tab[];
  activeTabId: string | null;
  activeTabByWorkspace: Record<string, string>;
  reading: Record<string, number>;
  closedIds: Set<string>;
}

/**
 * Close the group's tabs whose target lives under one of `rootPaths` and repair
 * the active tab / per-workspace active tab / reading positions around them.
 * Tabs from the other roots are preserved exactly (pin, preview, order, dirty).
 */
function closeTabsUnderRoots(
  state: AppState,
  workspaceId: string,
  rootPaths: string[],
): RootTabCleanup {
  const roots = rootPaths.filter(Boolean);
  const doomed = roots.length
    ? state.tabs.filter(
        (tab) => tab.workspaceId === workspaceId && roots.some((root) => tabLivesUnderRoot(tab, root)),
      )
    : [];
  if (doomed.length === 0) {
    return {
      tabs: state.tabs,
      activeTabId: state.activeTabId,
      activeTabByWorkspace: state.activeTabByWorkspace,
      reading: state.reading,
      closedIds: new Set<string>(),
    };
  }
  const closedIds = new Set(doomed.map((tab) => tab.id));
  const tabs = state.tabs.filter((tab) => !closedIds.has(tab.id));

  const activeTabByWorkspace = { ...state.activeTabByWorkspace };
  const remembered = activeTabByWorkspace[workspaceId];
  if (remembered && closedIds.has(remembered)) {
    const remaining = tabs.filter((tab) => tab.workspaceId === workspaceId);
    if (remaining.length > 0) activeTabByWorkspace[workspaceId] = remaining[0].id;
    else delete activeTabByWorkspace[workspaceId];
  }

  let activeTabId = state.activeTabId;
  if (activeTabId && closedIds.has(activeTabId)) {
    const ownerId = state.tabs.find((tab) => tab.id === activeTabId)?.workspaceId;
    activeTabId =
      ownerId === workspaceId
        ? (activeTabByWorkspace[workspaceId] ??
          tabs.find((tab) => tab.workspaceId === workspaceId)?.id ??
          null)
        : null;
  }

  let reading = state.reading;
  for (const id of closedIds) {
    const key = "reading:" + id;
    if (!(key in state.reading)) continue;
    if (reading === state.reading) reading = { ...state.reading };
    delete reading[key];
  }

  return { tabs, activeTabId, activeTabByWorkspace, reading, closedIds };
}

/** Rebuild the group-level fields that are derived from its roots. */
function withRoots(workspace: Workspace, roots: WorkspaceRoot[], extra?: Partial<Workspace>): Workspace {
  const primary = roots[0];
  return {
    ...workspace,
    ...extra,
    roots,
    path: primary?.path ?? workspace.path,
    isGit: roots.some((root) => root.isGit),
    gitBranch: primary?.gitBranch ?? null,
    gitRoot: primary?.gitRoot ?? null,
    available: roots.length > 0 && roots.every((root) => root.available !== false),
    lastOpenedAt: Date.now(),
  };
}

/** Dedupe parsed spec folders by canonical path, keeping the first name. */
function specFolders(folders: { path: string; name?: string }[]): { path: string; name: string }[] {
  const seen = new Set<string>();
  const result: { path: string; name: string }[] = [];
  for (const folder of folders) {
    const key = pathKey(folder.path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({ path: key, name: folder.name?.trim() || baseName(key) });
  }
  return result;
}

export const useAppStore = create<AppState>()((set, get) => ({
  hydrated: false,
  bootError: null,
  workspaceError: null,
  workspaces: [],
  activeWorkspaceId: null,
  tabs: [],
  activeTabId: null,
  activeTabByWorkspace: {},
  expanded: {},
  reading: {},
  settings: DEFAULT_SETTINGS,
  sidebarView: "files",
  sidebarOpen: true,
  outlineOpen: true,
  terminalOpen: false,
  paletteOpen: false,
  quickOpenOpen: false,
  settingsOpen: false,
  shortcutsOpen: false,
  welcomeOpen: false,
  notice: null,
  workspaceManage: null,
  gitInfo: {},
  gitStatus: {},
  rootGitInfo: {},
  rootGitStatus: {},
  gitVersion: 0,
  refreshToken: 0,
  searchFocusToken: 0,
  fsRevision: {},
  fsChangedAt: {},
  fsChangedPaths: {},
  fsNotice: null,
  fileOpNotice: null,
  drafts: {},

  async init() {
    try {
      const persisted = await api.stateLoad();
      const settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(persisted.settings ?? {}) });
      const rawWorkspaces = Array.isArray(persisted.workspaces) ? persisted.workspaces : [];

      const validated = await Promise.all(
        rawWorkspaces.map(async (workspace): Promise<Workspace> => {
          // Sessions persisted before standalone files / multi-root existed have
          // no `kind`; they must hydrate exactly like folder workspaces.
          const standalone =
            workspace.kind === "file" &&
            typeof workspace.entryFile === "string" &&
            workspace.entryFile.length > 0;
          const kind: WorkspaceKind = standalone
            ? "file"
            : workspace.kind === "workspace"
              ? "workspace"
              : "folder";
          const storedRoots = Array.isArray(workspace.roots) ? workspace.roots : [];
          const base: Workspace = {
            ...workspace,
            kind,
            entryFile: standalone ? workspace.entryFile : undefined,
            roots: storedRoots.length > 0 ? storedRoots : undefined,
            specPath: typeof workspace.specPath === "string" ? workspace.specPath : undefined,
            ignore: Array.isArray(workspace.ignore) ? workspace.ignore : [],
            addedAt: workspace.addedAt ?? Date.now(),
            lastOpenedAt: workspace.lastOpenedAt ?? Date.now(),
          };

          if (kind === "file") {
            try {
              const info = await api.workspaceOpen(base.path);
              // Re-registering the parent scope must not overwrite the file
              // workspace identity (id/name/entryFile) with the parent folder's.
              return {
                ...base,
                ...info,
                id: workspace.id || "file:" + workspace.entryFile,
                name: workspace.name || baseName(workspace.entryFile as string),
                kind: "file",
                entryFile: workspace.entryFile,
                roots: undefined,
                isGit: false,
                gitBranch: null,
                gitRoot: null,
                available: true,
              } as Workspace;
            } catch {
              return {
                ...base,
                kind: "file",
                isGit: false,
                gitBranch: null,
                gitRoot: null,
                available: false,
              } as Workspace;
            }
          }

          if (kind === "workspace") {
            const roots: WorkspaceRoot[] = [];
            const seen = new Set<string>();
            let missing = 0;
            for (const stored of storedRoots) {
              const key = pathKey(stored?.path ?? "");
              if (!key || seen.has(key)) continue;
              seen.add(key);
              try {
                // Every root is re-registered as a read scope on launch; the
                // persisted group identity (id/name/specPath) is preserved.
                const info = await api.workspaceOpen(stored.path);
                roots.push({
                  id: info.id || key,
                  path: info.path || key,
                  name: stored.name?.trim() || info.name,
                  isGit: info.isGit,
                  gitBranch: info.gitBranch ?? null,
                  gitRoot: info.gitRoot ?? null,
                  available: true,
                });
              } catch {
                missing += 1;
                roots.push({ ...stored, id: stored.id || key, path: stored.path || key, available: false });
              }
            }
            if (roots.length === 0) {
              // A corrupt group keeps its entry so the user can remove it.
              return { ...base, kind, roots: [], isGit: false, gitBranch: null, gitRoot: null, available: false };
            }
            const primary = roots[0];
            return {
              ...base,
              kind,
              roots,
              path: primary.path,
              name: base.name || baseName(base.specPath ?? primary.path),
              isGit: roots.some((root) => root.isGit),
              gitBranch: primary.gitBranch ?? null,
              gitRoot: primary.gitRoot ?? null,
              available: missing === 0,
            };
          }

          try {
            const info = await api.workspaceOpen(base.path);
            const merged: Workspace = { ...base, ...info, kind, entryFile: undefined };
            return { ...merged, roots: [rootFromInfo(merged, base.name)], available: true };
          } catch {
            // Keep the entry so an unmounted drive or deleted folder does not
            // silently erase the workspace (and its restored tab).
            return {
              ...base,
              kind,
              entryFile: undefined,
              isGit: false,
              gitBranch: null,
              gitRoot: null,
              roots: [
                {
                  id: base.id || base.path,
                  path: base.path,
                  name: base.name,
                  isGit: false,
                  gitBranch: null,
                  gitRoot: null,
                  available: false,
                },
              ],
              available: false,
            };
          }
        }),
      );
      const workspaces = validated;

      const session: PersistedSession = { ...emptySession(), ...(persisted.session ?? {}) };
      const validWorkspaceIds = new Set(workspaces.map((workspace) => workspace.id));
      const hasSessionWorkspace = Boolean(
        session.activeWorkspaceId && validWorkspaceIds.has(session.activeWorkspaceId),
      );
      const activeWorkspaceId = hasSessionWorkspace
        ? (session.activeWorkspaceId as string)
        : (workspaces.find((workspace) => workspace.available !== false)?.id ?? workspaces[0]?.id ?? null);

      const tabs: Tab[] = [];
      for (const stored of session.tabs ?? []) {
        if (!stored?.target || !validWorkspaceIds.has(stored.workspaceId)) continue;
        if (targetHasPath(stored.target) && !stored.target.path) continue;
        tabs.push(buildTab(stored.workspaceId, stored.target, Boolean(stored.pinned), false));
      }

      const activeTabByWorkspace: Record<string, string> = {};
      for (const [workspaceId, tabId] of Object.entries(session.activeTabByWorkspace ?? {})) {
        if (tabs.some((tab) => tab.id === tabId && tab.workspaceId === workspaceId)) {
          activeTabByWorkspace[workspaceId] = tabId;
        }
      }
      let activeTabId: string | null = null;
      if (activeWorkspaceId) {
        const candidate = activeTabByWorkspace[activeWorkspaceId];
        if (candidate) activeTabId = candidate;
        else activeTabId = tabs.find((tab) => tab.workspaceId === activeWorkspaceId)?.id ?? null;
      }

      set({
        settings,
        workspaces,
        activeWorkspaceId,
        tabs,
        activeTabId,
        activeTabByWorkspace,
        expanded: session.expanded ?? {},
        reading: session.reading ?? {},
        sidebarView: session.sidebarView ?? "files",
        sidebarOpen: session.sidebarOpen ?? true,
        outlineOpen: session.outlineOpen ?? settings.showOutline,
        terminalOpen: session.terminalOpen ?? false,
        hydrated: true,
        welcomeOpen: workspaces.length === 0 || !hasSessionWorkspace,
      });

      window.addEventListener("beforeunload", () => {
        void get().persistNow();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") void get().persistNow();
      });

      await get().refreshGit(activeWorkspaceId ?? undefined);
    } catch (error) {
      set({
        hydrated: true,
        bootError: error instanceof Error ? error.message : String(error),
        welcomeOpen: true,
      });
    }
  },

  async addWorkspace(path) {
    try {
      const info = await api.workspaceOpen(path);
      const existing = get().workspaces.find((workspace) => workspace.id === info.id);
      if (existing) {
        // The folder may have been unavailable on the last launch; opening it
        // successfully is what makes the stored entry usable again.
        const refreshed: Workspace = {
          ...existing,
          ...info,
          kind: "folder",
          entryFile: undefined,
          roots: [rootFromInfo({ ...info, name: existing.name })],
          available: true,
          lastOpenedAt: Date.now(),
        };
        set((state) => ({
          workspaces: state.workspaces.map((item) =>
            item.id === existing.id ? refreshed : item,
          ),
          workspaceError: null,
        }));
        get().selectWorkspace(existing.id);
        return refreshed;
      }
      const workspace: Workspace = makeFolderWorkspace(info);
      set((state) => ({
        workspaces: [...state.workspaces, workspace],
        activeWorkspaceId: workspace.id,
        welcomeOpen: false,
        workspaceError: null,
      }));
      get().selectWorkspace(workspace.id);
      schedulePersist();

      void (async () => {
        try {
          const ignore = [...get().settings.ignorePatterns, ...workspace.ignore];
          const files = await api.fileIndex(workspace.path, ignore, 20000);
          const readme = findReadme(files);
          if (readme) {
            get().openFile(workspace.path + "/" + readme, { workspaceId: workspace.id, preview: true });
          }
        } catch {
          // Opening the README is a nicety, never a failure.
        }
      })();

      if (workspace.isGit) void get().refreshGit(workspace.id);
      return workspace;
    } catch (error) {
      // A failed "open folder" must never replace the whole app with a boot screen.
      set({ workspaceError: error instanceof Error ? error.message : String(error) });
      return null;
    }
  },

  async addWorkspaceInteractive() {
    const { pickFolder } = await import("@/lib/ipc");
    const path = await pickFolder(get().settings.language === "zh" ? "打开文件夹" : "Open Folder");
    if (path) await get().addWorkspace(path);
  },

  async openFileInteractive() {
    const lang = get().settings.language;
    try {
      const path = await pickFile(lang === "zh" ? "打开文件" : "Open File");
      if (!path) return;
      await get().openStandaloneFile(path);
    } catch (error) {
      set({ workspaceError: errorMessage(error) });
    }
  },

  async openStandaloneFile(path) {
    try {
      const parent = dirName(path);
      if (!parent || parent === path) throw new Error("Not a file path: " + path);
      // Always register the parent folder scope through the existing command, so
      // the read boundary is identical to "Open Folder" and relative markdown
      // images resolve.
      const info = await api.workspaceOpen(parent);
      const workspace = standaloneWorkspace(info, path);
      const existing = get().workspaces.find(
        (item) => item.id === workspace.id || (isStandaloneWorkspace(item) && item.entryFile === workspace.entryFile),
      );
      if (existing) {
        const entryFile = existing.entryFile;
        set((state) => ({
          activeWorkspaceId: existing.id,
          welcomeOpen: false,
          workspaceError: null,
          workspaces: state.workspaces.map((item) =>
            item.id === existing.id
              ? {
                  ...item,
                  ...info,
                  id: existing.id,
                  name: existing.name,
                  kind: "file",
                  entryFile: existing.entryFile,
                  isGit: false,
                  gitBranch: null,
                  gitRoot: null,
                  available: true,
                  lastOpenedAt: Date.now(),
                }
              : item,
          ),
        }));
        if (entryFile) get().openFile(entryFile, { workspaceId: existing.id });
        schedulePersist();
        return;
      }
      set((state) => ({
        workspaces: [...state.workspaces, workspace],
        activeWorkspaceId: workspace.id,
        welcomeOpen: false,
        workspaceError: null,
      }));
      // No fileIndex / README / git for a standalone file: the sidebar shows the
      // single-file card instead of a tree and there is no repository context.
      if (workspace.entryFile) {
        get().openFile(workspace.entryFile, { workspaceId: workspace.id });
      }
      schedulePersist();
    } catch (error) {
      set({ workspaceError: errorMessage(error) });
    }
  },

  async openWorkspaceFileInteractive() {
    const lang = get().settings.language;
    try {
      const picked = await pickWorkspaceFile(lang === "zh" ? "打开工作区文件" : "Open Workspace File");
      if (!picked) return;
      const spec = await readWorkspaceSpec(picked);
      if (!spec.folders.length) {
        set({
          workspaceError:
            lang === "zh"
              ? "该工作区文件中没有可用的文件夹"
              : "No usable folders in this workspace file",
        });
        return;
      }
      // The group identity is the canonical spec path; the native parser
      // reports it, the browser mock falls back to the picked path.
      const specPath = pathKey(spec.specPath ?? picked);
      const groupId = "workspace:" + specPath;

      // Dedupe folders by canonical path before registering anything: a spec
      // that lists the same folder twice must not create duplicate roots.
      const folders: { path: string; name: string }[] = [];
      const seen = new Set<string>();
      for (const folder of spec.folders) {
        const key = pathKey(folder.path);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        folders.push({ path: key, name: folder.name?.trim() || baseName(key) });
      }
      if (!folders.length) {
        set({
          workspaceError:
            lang === "zh"
              ? "该工作区文件中没有可用的文件夹"
              : "No usable folders in this workspace file",
        });
        return;
      }

      // Register every root as a read scope and collect fresh metadata.
      const roots: WorkspaceRoot[] = [];
      let failed = 0;
      for (const folder of folders) {
        try {
          const info = await api.workspaceOpen(folder.path);
          roots.push(rootFromInfo({ ...info, name: folder.name || info.name }));
        } catch {
          failed += 1;
          roots.push({
            id: folder.path,
            path: folder.path,
            name: folder.name,
            isGit: false,
            gitBranch: null,
            gitRoot: null,
            available: false,
          });
        }
      }
      if (!roots.some((root) => root.available !== false)) {
        set({
          workspaceError:
            lang === "zh"
              ? "该工作区文件中没有可用的文件夹"
              : "No usable folders in this workspace file",
        });
        return;
      }

      const now = Date.now();
      const existing = get().workspaces.find(
        (item) =>
          item.id === groupId ||
          (item.kind === "workspace" && pathKey(item.specPath ?? "") === specPath),
      );
      const primary = roots[0];
      const group: Workspace = {
        id: groupId,
        name: baseName(specPath) || "workspace",
        path: primary.path,
        isGit: roots.some((root) => root.isGit),
        gitBranch: primary.gitBranch ?? null,
        gitRoot: primary.gitRoot ?? null,
        addedAt: existing?.addedAt ?? now,
        lastOpenedAt: now,
        ignore: existing?.ignore ?? [],
        kind: "workspace",
        roots,
        specPath,
        available: failed === 0,
      };

      // Plain folder workspaces that are roots of this spec are absorbed into
      // the group (VS Code replaces the window's folder when a workspace file
      // is opened): their tabs and expansion move to the group instead of
      // leaving duplicate entries and duplicate trees behind.
      const rootKeys = new Set(roots.map((root) => pathKey(root.path)));
      const absorbed = get().workspaces.filter(
        (item) =>
          item.kind !== "file" &&
          item.kind !== "workspace" &&
          rootKeys.has(pathKey(item.path)),
      );
      const absorbedIds = new Set(absorbed.map((item) => item.id));

      set((state) => {
        const workspaces: Workspace[] = [];
        for (const item of state.workspaces) {
          if (item.id === group.id || absorbedIds.has(item.id)) continue;
          workspaces.push(item);
        }
        workspaces.push(group);

        const tabs = state.tabs.map((tab) =>
          absorbedIds.has(tab.workspaceId) ? { ...tab, workspaceId: group.id } : tab,
        );

        const activeTabByWorkspace: Record<string, string> = {};
        for (const [workspaceId, tabId] of Object.entries(state.activeTabByWorkspace)) {
          const nextId = absorbedIds.has(workspaceId) ? group.id : workspaceId;
          if (tabs.some((tab) => tab.id === tabId && tab.workspaceId === nextId)) {
            activeTabByWorkspace[nextId] = tabId;
          }
        }

        const expanded = { ...state.expanded };
        for (const item of absorbed) {
          const root = roots.find((candidate) => pathKey(candidate.path) === pathKey(item.path));
          if (expanded[item.id]) {
            expanded[expandedStateKey(group.id, root?.id ?? item.path)] = expanded[item.id];
            delete expanded[item.id];
          }
        }

        const groupTabs = tabs.filter((tab) => tab.workspaceId === group.id);
        const activeTabId = activeTabByWorkspace[group.id] ?? groupTabs[0]?.id ?? null;

        return {
          workspaces,
          tabs,
          expanded,
          activeTabByWorkspace,
          activeWorkspaceId: group.id,
          activeTabId,
          welcomeOpen: false,
          workspaceError: null,
          notice: {
            kind: "workspace-opened" as const,
            count: roots.length,
            skipped: spec.skipped + failed,
          },
        };
      });
      get().selectWorkspace(group.id);
      void get().refreshGit(group.id);
      schedulePersist();
    } catch (error) {
      set({ workspaceError: errorMessage(error) });
    }
  },

  async addRootToWorkspace(workspaceId) {
    const language = get().settings.language;
    const workspace = get().workspaces.find((item) => item.id === workspaceId);
    if (!workspace || workspace.kind !== "workspace") return;
    try {
      const picked = await pickFolder(
        language === "zh" ? "添加文件夹到工作区" : "Add Folder to Workspace",
      );
      if (!picked) return;
      const key = pathKey(picked);
      if (!key) return;
      const before = get().workspaces.find((item) => item.id === workspaceId);
      if (!before) return;
      // A folder can be a root of a group only once; duplicates are rejected
      // before the scope is registered so nothing half-applies.
      if (rootsOf(before).some((root) => pathKey(root.path) === key)) {
        set({
          workspaceManage: {
            kind: "error",
            workspaceId,
            count: rootsOf(before).length,
            message: translate(language, "workspace.rootExists", { name: baseName(key) }),
          },
        });
        return;
      }
      const info = await api.workspaceOpen(key);
      const root = rootFromInfo(info);
      set((state) => {
        const current = state.workspaces.find((item) => item.id === workspaceId);
        if (!current) return {};
        const roots = [...rootsOf(current), root];
        const group = withRoots(current, roots);
        const expanded = { ...state.expanded };
        const rootKey = expandedStateKey(workspaceId, root.id);
        if (!(rootKey in expanded)) expanded[rootKey] = [];
        return {
          workspaces: state.workspaces.map((item) => (item.id === workspaceId ? group : item)),
          expanded,
          activeWorkspaceId: workspaceId,
          // "Expand group": make sure the sidebar is showing the tree and the
          // new root is reachable rather than leaving the reader on Welcome.
          sidebarView: "files" as const,
          sidebarOpen: true,
          welcomeOpen: false,
          workspaceManage: {
            kind: "root-added" as const,
            workspaceId,
            count: roots.length,
            added: 1,
            name: root.name,
          },
          ...bumpWorkspaceRevision(state, workspaceId),
        };
      });
      void get().refreshGit(workspaceId);
      schedulePersist();
    } catch (error) {
      set((state) => {
        const current = state.workspaces.find((item) => item.id === workspaceId);
        const detail = errorMessage(error);
        return {
          workspaceManage: {
            kind: "error" as const,
            workspaceId,
            count: current ? rootsOf(current).length : 0,
            message:
              translate(language, "workspace.addFolderFailed") + (detail ? " " + detail : ""),
          },
        };
      });
    }
  },

  async removeRootFromWorkspace(workspaceId, rootId) {
    const state = get();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace || workspace.kind !== "workspace") return;
    const roots = rootsOf(workspace);
    const root = roots.find(
      (item) => item.id === rootId || pathKey(item.path) === pathKey(rootId),
    );
    if (!root) return;
    // Documented behaviour (docs/WORKSPACE.md): removing the last root closes the
    // group, and the Welcome screen returns when it was the only workspace.
    if (roots.length <= 1) {
      // removeWorkspace releases every root scope (with its own shared-path guard)
      // and returns to Welcome when this was the only workspace.
      set({ workspaceManage: null });
      get().removeWorkspace(workspaceId);
      return;
    }
    releaseWorkspaceScopes(state.workspaces, [root.path], workspaceId);
    set((current) => {
      const target = current.workspaces.find((item) => item.id === workspaceId);
      if (!target) return {};
      const remaining = rootsOf(target).filter((item) => item.id !== root.id);
      if (remaining.length === rootsOf(target).length) return {};
      const group = withRoots(target, remaining);
      const cleanup = closeTabsUnderRoots(current, workspaceId, [root.path]);
      const expanded = { ...current.expanded };
      delete expanded[expandedStateKey(workspaceId, root.id)];
      const rootGitInfo = { ...current.rootGitInfo };
      const rootGitStatus = { ...current.rootGitStatus };
      delete rootGitInfo[root.id];
      delete rootGitStatus[root.id];
      return {
        workspaces: current.workspaces.map((item) => (item.id === workspaceId ? group : item)),
        tabs: cleanup.tabs,
        activeTabId: cleanup.activeTabId,
        activeTabByWorkspace: cleanup.activeTabByWorkspace,
        reading: cleanup.reading,
        drafts: withoutDrafts(current.drafts, cleanup.closedIds),
        expanded,
        rootGitInfo,
        rootGitStatus,
        workspaceManage: {
          kind: "root-removed" as const,
          workspaceId,
          count: remaining.length,
          removed: 1,
          name: root.name,
        },
        ...bumpWorkspaceRevision(current, workspaceId),
      };
    });
    void get().refreshGit(workspaceId);
    schedulePersist();
  },

  async reloadWorkspaceSpec(workspaceId) {
    const language = get().settings.language;
    const workspace = get().workspaces.find((item) => item.id === workspaceId);
    if (!workspace || workspace.kind !== "workspace" || !workspace.specPath) {
      set({
        workspaceManage: {
          kind: "error",
          workspaceId,
          count: workspace ? rootsOf(workspace).length : 0,
          message: translate(language, "workspace.reloadNoSpec"),
        },
      });
      return;
    }
    try {
      // Parse first: a malformed or missing spec must leave the open roots alone.
      const spec = await readWorkspaceSpec(workspace.specPath);
      const folders = specFolders(spec.folders);
      if (!folders.length) throw new Error(translate(language, "workspace.noUsableRoots"));
      const before = get().workspaces.find((item) => item.id === workspaceId) ?? workspace;
      const previous = new Map(rootsOf(before).map((root) => [pathKey(root.path), root]));
      const roots: WorkspaceRoot[] = [];
      let failed = 0;
      let added = 0;
      for (const folder of folders) {
        const key = pathKey(folder.path);
        const old = previous.get(key);
        if (!old) added += 1;
        try {
          // Re-register every folder: this picks up a folder that came back, a
          // new root, or a branch change without changing the persisted id.
          const info = await api.workspaceOpen(folder.path);
          roots.push({
            ...rootFromInfo({ ...info, name: folder.name || info.name }),
            id: old?.id ?? info.id ?? key,
            name: folder.name || info.name,
          });
        } catch {
          failed += 1;
          roots.push(
            old
              ? { ...old, name: folder.name || old.name, available: false }
              : {
                  id: key,
                  path: folder.path,
                  name: folder.name,
                  isGit: false,
                  gitBranch: null,
                  gitRoot: null,
                  available: false,
                },
          );
        }
      }
      // A spec whose folders all fail to open must not silently gut the group:
      // fail inline and leave the current roots untouched (same rule as open).
      if (!roots.some((root) => root.available !== false)) {
        throw new Error(translate(language, "workspace.noUsableRoots"));
      }
      const kept = new Set(roots.map((root) => pathKey(root.path)));
      const stale = rootsOf(before).filter((root) => !kept.has(pathKey(root.path)));
      if (stale.length > 0) {
        releaseWorkspaceScopes(get().workspaces, stale.map((root) => root.path), workspaceId);
      }
      set((current) => {
        const target = current.workspaces.find((item) => item.id === workspaceId);
        if (!target) return {};
        const group = withRoots(target, roots, {
          name: baseName(target.specPath ?? "") || target.name,
        });
        // Tabs from surviving roots (even another root's copy of the same file)
        // keep their identity; only the removed paths are closed.
        const cleanup = closeTabsUnderRoots(current, workspaceId, stale.map((root) => root.path));
        const expanded = { ...current.expanded };
        const rootGitInfo = { ...current.rootGitInfo };
        const rootGitStatus = { ...current.rootGitStatus };
        for (const root of stale) {
          delete expanded[expandedStateKey(workspaceId, root.id)];
          delete rootGitInfo[root.id];
          delete rootGitStatus[root.id];
        }
        return {
          workspaces: current.workspaces.map((item) => (item.id === workspaceId ? group : item)),
          tabs: cleanup.tabs,
          activeTabId: cleanup.activeTabId,
          activeTabByWorkspace: cleanup.activeTabByWorkspace,
          reading: cleanup.reading,
          drafts: withoutDrafts(current.drafts, cleanup.closedIds),
          expanded,
          rootGitInfo,
          rootGitStatus,
          workspaceManage: {
            kind: "reloaded" as const,
            workspaceId,
            count: roots.length,
            added,
            removed: stale.length,
            skipped: failed,
          },
          ...bumpWorkspaceRevision(current, workspaceId),
        };
      });
      void get().refreshGit(workspaceId);
      schedulePersist();
    } catch (error) {
      set((state) => {
        const current = state.workspaces.find((item) => item.id === workspaceId);
        const detail = errorMessage(error);
        return {
          workspaceManage: {
            kind: "error" as const,
            workspaceId,
            count: current ? rootsOf(current).length : 0,
            message:
              translate(language, "workspace.reloadFailed") + (detail ? " " + detail : ""),
          },
        };
      });
    }
  },

  dismissWorkspaceManage() {
    if (get().workspaceManage === null) return;
    set({ workspaceManage: null });
  },

  dismissNotice() {
    if (get().notice === null) return;
    set({ notice: null });
  },

  removeWorkspace(id) {
    const current = get();
    const workspace = current.workspaces.find((item) => item.id === id);
    if (workspace) {
      // Every root is closed, unless another workspace still references the
      // same canonical folder (a shared root, or the parent folder of a
      // standalone file). `workspace_close` takes paths, not workspace ids.
      const stillUsed = new Set<string>();
      for (const other of current.workspaces) {
        if (other.id === id) continue;
        stillUsed.add(pathKey(other.path));
        for (const root of rootsOf(other)) stillUsed.add(pathKey(root.path));
      }
      const roots = rootsOf(workspace);
      const pathsToClose = roots.length > 0 ? roots.map((root) => root.path) : [workspace.path];
      for (const path of pathsToClose) {
        if (!pathKey(path) || stillUsed.has(pathKey(path))) continue;
        void api.workspaceClose(path).catch(() => undefined);
      }
    }
    set((state) => {
      const removedRoots = workspace ? rootsOf(workspace) : [];
      const workspaces = state.workspaces.filter((item) => item.id !== id);
      const tabs = state.tabs.filter((tab) => tab.workspaceId !== id);
      const removedTabIds = state.tabs.filter((tab) => tab.workspaceId === id).map((tab) => tab.id);
      const activeTabByWorkspace = { ...state.activeTabByWorkspace };
      delete activeTabByWorkspace[id];
      const expanded = { ...state.expanded };
      delete expanded[id];
      for (const root of removedRoots) delete expanded[expandedStateKey(id, root.id)];
      let activeWorkspaceId = state.activeWorkspaceId;
      if (activeWorkspaceId === id) activeWorkspaceId = workspaces[0]?.id ?? null;
      let activeTabId = state.activeTabId;
      if (!tabs.some((tab) => tab.id === activeTabId)) {
        activeTabId = activeWorkspaceId ? (activeTabByWorkspace[activeWorkspaceId] ?? tabs.find((tab) => tab.workspaceId === activeWorkspaceId)?.id ?? null) : null;
      }
      return {
        workspaces,
        tabs,
        expanded,
        activeWorkspaceId,
        activeTabId,
        activeTabByWorkspace,
        drafts: withoutDrafts(state.drafts, removedTabIds),
        welcomeOpen: workspaces.length === 0,
      };
    });
    schedulePersist();
  },

  selectWorkspace(id) {
    const state = get();
    if (state.activeWorkspaceId === id) {
      if (state.welcomeOpen) set({ welcomeOpen: false });
      return;
    }
    const workspace = state.workspaces.find((item) => item.id === id);
    if (!workspace) return;
    const tabs = state.tabs.filter((tab) => tab.workspaceId === id);
    const remembered = state.activeTabByWorkspace[id];
    const nextActive = tabs.some((tab) => tab.id === remembered) ? remembered : (tabs[0]?.id ?? null);
    set({
      activeWorkspaceId: id,
      activeTabId: nextActive,
      welcomeOpen: false,
      workspaces: state.workspaces.map((item) => (item.id === id ? { ...item, lastOpenedAt: Date.now() } : item)),
    });
    if (nextActive) {
      set((s) => ({ activeTabByWorkspace: { ...s.activeTabByWorkspace, [id]: nextActive } }));
    }
    schedulePersist();
    if (workspace.isGit) void get().refreshGit(id);
  },

  openFile(path, options = {}) {
    const state = get();
    const owner = resolvePathOwner(
      state.workspaces,
      path,
      options.workspaceId ?? state.activeWorkspaceId,
    );
    const workspace =
      owner?.workspace ??
      (options.workspaceId ? state.workspaces.find((item) => item.id === options.workspaceId) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;

    // `relPath` is always relative to the owning root, so files from different
    // roots of one group keep distinct, meaningful tab subtitles.
    const relPath =
      owner && owner.workspace.id === workspace.id
        ? owner.relPath
        : relativePath(rootPathForFile(workspace, path), path);
    const existing = state.tabs.find((tab) => tab.target.kind === "file" && tab.target.path === path);
    if (existing) {
      const sameTarget = existing.target.kind === "file" ? existing.target : null;
      const shouldReveal = options.line !== undefined && options.line !== sameTarget?.line;
      set((s) => ({
        activeTabId: existing.id,
        tabs: s.tabs.map((tab) =>
          tab.id === existing.id
            ? {
                ...tab,
                // A tab opened through another workspace moves to the requested
                // one (e.g. a folder was absorbed into a multi-root group).
                workspaceId: workspace.id,
                target: { kind: "file", path, relPath, line: options.line ?? (tab.target.kind === "file" ? tab.target.line : undefined) },
                revealToken: shouldReveal ? tab.revealToken + 1 : tab.revealToken,
                preview: tab.pinned ? false : (options.preview ?? tab.preview),
              }
            : tab,
        ),
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: existing.id },
        welcomeOpen: false,
      }));
      schedulePersist();
      return;
    }

    const target: TabTarget = { kind: "file", path, relPath, line: options.line };
    const preview = Boolean(options.preview);
    const tab = buildTab(workspace.id, target, false, preview);

    set((s) => {
      let tabs = [...s.tabs];
      if (preview) {
        const existingPreview = tabs.find((item) => item.workspaceId === workspace.id && item.preview && !item.pinned);
        if (existingPreview) {
          tabs = tabs.filter((item) => item.id !== existingPreview.id && item.id !== tab.id);
          const index = s.tabs.findIndex((item) => item.id === existingPreview.id);
          tabs.splice(Math.max(0, index), 0, tab);
        } else {
          tabs.push(tab);
        }
      } else {
        tabs.push(tab);
      }
      return {
        tabs,
        activeTabId: tab.id,
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: tab.id },
        welcomeOpen: false,
      };
    });
    schedulePersist();
  },

  openDiff(path, status, commitId, workspaceId?: string) {
    const state = get();
    const owner = resolvePathOwner(state.workspaces, path, workspaceId ?? state.activeWorkspaceId);
    const workspace =
      owner?.workspace ??
      (workspaceId ? state.workspaces.find((item) => item.id === workspaceId) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;
    const relPath =
      owner && owner.workspace.id === workspace.id
        ? owner.relPath
        : relativePath(rootPathForFile(workspace, path), path);
    const target: TabTarget = { kind: "git-diff", path, relPath, status, commitId };
    const id = tabIdFor(target);
    const existing = state.tabs.find((tab) => tab.id === id);
    if (existing) {
      set((s) => ({
        activeTabId: id,
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: id },
      }));
      return;
    }
    const tab = buildTab(workspace.id, target, false, false);
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: tab.id },
      welcomeOpen: false,
    }));
    schedulePersist();
  },

  openCommit(commitId, options: { workspaceId?: string; rootPath?: string } = {}) {
    const state = get();
    const workspace =
      (options.workspaceId ? state.workspaces.find((item) => item.id === options.workspaceId) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;
    const target: TabTarget = { kind: "commit", commitId, rootPath: options.rootPath };
    const id = tabIdFor(target);
    const existing = state.tabs.find((tab) => tab.id === id);
    if (existing) {
      set((s) => ({
        activeTabId: id,
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: id },
      }));
      return;
    }
    const tab = buildTab(workspace.id, target, false, false);
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: tab.id },
      welcomeOpen: false,
    }));
    schedulePersist();
  },

  closeTab(id) {
    const closing = get().tabs.find((item) => item.id === id);
    if (closing && !confirmDiscardTabs([closing])) return;
    set((state) => {
      const tab = state.tabs.find((item) => item.id === id);
      if (!tab) return state;
      const workspaceTabs = state.tabs.filter((item) => item.workspaceId === tab.workspaceId);
      const index = workspaceTabs.findIndex((item) => item.id === id);
      const remaining = state.tabs.filter((item) => item.id !== id);
      let activeTabId = state.activeTabId;
      if (activeTabId === id) {
        const nextInWorkspace = workspaceTabs[index + 1] ?? workspaceTabs[index - 1] ?? null;
        activeTabId = nextInWorkspace && nextInWorkspace.id !== id ? nextInWorkspace.id : null;
      }
      const activeTabByWorkspace = { ...state.activeTabByWorkspace };
      if (activeTabId) activeTabByWorkspace[tab.workspaceId] = activeTabId;
      else delete activeTabByWorkspace[tab.workspaceId];
      return {
        ...state,
        tabs: remaining,
        activeTabId,
        activeTabByWorkspace,
        drafts: withoutDrafts(state.drafts, [id]),
      };
    });
    schedulePersist();
  },

  closeOtherTabs(id) {
    const target = get().tabs.find((item) => item.id === id);
    if (!target) return;
    const closing = get().tabs.filter(
      (item) => item.workspaceId === target.workspaceId && item.id !== id && !item.pinned,
    );
    if (!confirmDiscardTabs(closing)) return;
    set((state) => {
      const tab = state.tabs.find((item) => item.id === id);
      if (!tab) return state;
      const tabs = state.tabs.filter(
        (item) => item.workspaceId !== tab.workspaceId || item.id === id || item.pinned,
      );
      const kept = new Set(tabs.map((item) => item.id));
      const removed: string[] = [];
      for (const item of state.tabs) if (!kept.has(item.id)) removed.push(item.id);
      return {
        tabs,
        activeTabId: id,
        drafts: withoutDrafts(state.drafts, removed),
      };
    });
    schedulePersist();
  },

  closeAllTabs() {
    const state = get();
    const workspaceId = state.activeWorkspaceId;
    const closing = state.tabs.filter((tab) => tab.workspaceId === workspaceId && !tab.pinned);
    if (!confirmDiscardTabs(closing)) return;
    set((previous) => {
      const tabs = previous.tabs.filter(
        (tab) => tab.workspaceId !== workspaceId || tab.pinned,
      );
      const activeTabByWorkspace = { ...previous.activeTabByWorkspace };
      const remaining = tabs.filter((tab) => tab.workspaceId === workspaceId);
      let activeTabId: string | null = previous.activeTabId;
      if (workspaceId) {
        if (remaining.length > 0) {
          activeTabId = remaining[0].id;
          activeTabByWorkspace[workspaceId] = remaining[0].id;
        } else {
          activeTabId = null;
          delete activeTabByWorkspace[workspaceId];
        }
      }
      const kept = new Set(tabs.map((tab) => tab.id));
      const removed: string[] = [];
      for (const tab of previous.tabs) if (!kept.has(tab.id)) removed.push(tab.id);
      return {
        tabs,
        activeTabId,
        activeTabByWorkspace,
        drafts: withoutDrafts(previous.drafts, removed),
      };
    });
    schedulePersist();
  },

  setTabDirty(tabId, dirty) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || Boolean(tab.dirty) === dirty) return;
    set((state) => ({
      tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, dirty } : item)),
    }));
  },

  markTabSaved(tabId, mtime) {
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId
          ? { ...item, dirty: false, savedMtime: mtime, externalChange: false }
          : item,
      ),
      drafts: withoutDrafts(state.drafts, [tabId]),
    }));
  },

  requestSave(tabId) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || tab.target.kind !== "file" || !tab.dirty) return;
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId ? { ...item, saveToken: (item.saveToken ?? 0) + 1 } : item,
      ),
    }));
  },

  requestSaveAll() {
    const state = get();
    if (!state.tabs.some((tab) => tab.workspaceId === state.activeWorkspaceId && tab.dirty)) return;
    set((previous) => ({
      tabs: previous.tabs.map((tab) =>
        tab.workspaceId === previous.activeWorkspaceId && tab.dirty
          ? { ...tab, saveToken: (tab.saveToken ?? 0) + 1 }
          : tab,
      ),
    }));
  },

  setTabExternalChange(tabId, externalChange) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || Boolean(tab.externalChange) === externalChange) return;
    set((state) => ({
      tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, externalChange } : item)),
    }));
  },

  setTabDraft(tabId, text) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || !tab.dirty) return;
    if (get().drafts[tabId] === text) return;
    set((state) => ({ drafts: { ...state.drafts, [tabId]: text } }));
  },

  clearTabDraft(tabId) {
    if (!(tabId in get().drafts)) return;
    set((state) => ({ drafts: withoutDrafts(state.drafts, [tabId]) }));
  },

  activateTab(id) {
    const tab = get().tabs.find((item) => item.id === id);
    if (!tab) return;
    set((state) => ({
      activeTabId: id,
      activeTabByWorkspace: { ...state.activeTabByWorkspace, [tab.workspaceId]: id },
    }));
    schedulePersist();
  },

  pinTab(id) {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === id ? { ...tab, pinned: !tab.pinned, preview: false } : tab,
      ),
    }));
    schedulePersist();
  },

  reorderTab(id, toIndex) {
    set((state) => {
      const tab = state.tabs.find((item) => item.id === id);
      if (!tab) return state;
      const workspaceTabs = state.tabs.filter((item) => item.workspaceId === tab.workspaceId);
      const fromIndex = workspaceTabs.findIndex((item) => item.id === id);
      if (fromIndex < 0) return state;
      const reordered = [...workspaceTabs];
      const [moved] = reordered.splice(fromIndex, 1);
      reordered.splice(Math.max(0, Math.min(toIndex, reordered.length)), 0, moved);
      const others = state.tabs.filter((item) => item.workspaceId !== tab.workspaceId);
      const tabs = [...reordered, ...others];
      return { tabs };
    });
    schedulePersist();
  },

  updateSettings(patch) {
    set((state) => ({ settings: { ...state.settings, ...patch } }));
    schedulePersist();
  },

  resetSettings() {
    set({ settings: DEFAULT_SETTINGS });
    schedulePersist();
  },

  setSidebarView(view) {
    set((state) => ({
      sidebarView: view,
      sidebarOpen: true,
      searchFocusToken: view === "search" ? state.searchFocusToken + 1 : state.searchFocusToken,
    }));
    schedulePersist();
  },

  toggleSidebar() {
    set((state) => ({ sidebarOpen: !state.sidebarOpen }));
    schedulePersist();
  },

  setOutlineOpen(open) {
    set({ outlineOpen: open });
    schedulePersist();
  },

  toggleOutline() {
    set((state) => ({ outlineOpen: !state.outlineOpen }));
    schedulePersist();
  },

  setTerminalOpen(open) {
    set({ terminalOpen: open });
    schedulePersist();
  },

  toggleTerminal() {
    set((state) => ({ terminalOpen: !state.terminalOpen }));
    schedulePersist();
  },

  setPaletteOpen(open) {
    set({ paletteOpen: open, quickOpenOpen: open ? false : get().quickOpenOpen });
  },

  setQuickOpenOpen(open) {
    set({ quickOpenOpen: open, paletteOpen: open ? false : get().paletteOpen });
  },

  setSettingsOpen(open) {
    set({ settingsOpen: open });
  },

  setShortcutsOpen(open) {
    set({ shortcutsOpen: open });
  },

  setWelcomeOpen(open) {
    set({ welcomeOpen: open });
  },

  async refreshGit(workspaceId) {
    const targetId = workspaceId ?? get().activeWorkspaceId;
    if (!targetId) return;
    const workspace = get().workspaces.find((item) => item.id === targetId);
    if (!workspace) return;
    const ignore = [...get().settings.ignorePatterns, ...workspace.ignore];
    // A multi-root workspace refreshes every root; a folder refreshes its one
    // root. Results are kept per root so the Changes pane can render sections,
    // and merged per workspace for counts / the branch chip.
    const roots = rootsOf(workspace).filter((root) => root.available !== false);
    const requestId = (gitRequests[targetId] ?? 0) + 1;
    gitRequests[targetId] = requestId;
    const results = await Promise.all(
      roots.map(async (root) => {
        if (!root.isGit) return { root, info: null as GitInfo | null, status: [] as GitStatusEntry[] };
        try {
          const [info, status] = await Promise.all([
            api.gitInfo(root.path),
            api.gitStatus(root.path, ignore),
          ]);
          return { root, info, status };
        } catch {
          return { root, info: null as GitInfo | null, status: [] as GitStatusEntry[] };
        }
      }),
    );
    if (gitRequests[targetId] !== requestId) return;
    const mergedStatus = results.flatMap((entry) => entry.status);
    const primary = results[0] ?? null;
    set((state) => {
      const rootGitInfo = { ...state.rootGitInfo };
      const rootGitStatus = { ...state.rootGitStatus };
      for (const entry of results) {
        rootGitInfo[entry.root.id] = entry.info;
        rootGitStatus[entry.root.id] = entry.status;
      }
      return {
        rootGitInfo,
        rootGitStatus,
        gitInfo: { ...state.gitInfo, [targetId]: primary?.info ?? null },
        gitStatus: { ...state.gitStatus, [targetId]: mergedStatus },
        gitVersion: state.gitVersion + 1,
        workspaces: state.workspaces.map((item) => {
          if (item.id !== targetId) return item;
          const updatedRoots = rootsOf(item).map((root) => {
            const result = results.find((entry) => entry.root.id === root.id);
            if (!result) return root;
            return {
              ...root,
              isGit: result.root.isGit,
              gitBranch: result.info?.branch ?? root.gitBranch ?? null,
              gitRoot: result.info?.root ?? root.gitRoot ?? null,
            };
          });
          return {
            ...item,
            roots: updatedRoots,
            isGit: updatedRoots.some((root) => root.isGit),
            gitBranch: updatedRoots[0]?.gitBranch ?? null,
            gitRoot: updatedRoots[0]?.gitRoot ?? null,
          };
        }),
      };
    });
  },

  async stageGit(paths, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitStage(target.rootPath, paths);
    await get().refreshGit(target.workspace.id);
    get().refreshWorkspace();
  },

  async unstageGit(paths, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitUnstage(target.rootPath, paths);
    await get().refreshGit(target.workspace.id);
    get().refreshWorkspace();
  },

  async discardGit(paths, includeUntracked, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitDiscard(target.rootPath, paths, includeUntracked);
    await get().refreshGit(target.workspace.id);
    get().refreshWorkspace();
  },

  async commitGit(message, options) {
    const target = gitWriteTarget(get(), options);
    if (!target) throw new Error("No workspace is open");
    const result = await api.gitCommit(target.rootPath, message);
    await get().refreshGit(target.workspace.id);
    get().refreshWorkspace();
    return result;
  },

  createFile(parentPath, name, options) {
    return createEntry(get, set, "file", parentPath, name, options);
  },

  createFolder(parentPath, name, options) {
    return createEntry(get, set, "dir", parentPath, name, options);
  },

  renamePath(path, newPath, options) {
    return renameEntry(get, set, path, newPath, options);
  },

  movePath(path, destinationDir, options) {
    return renameEntry(get, set, path, joinChildPath(destinationDir, baseName(path)), options);
  },

  deletePath(path, options) {
    return deleteEntry(get, set, path, options);
  },

  dismissFileOpNotice() {
    if (get().fileOpNotice === null) return;
    set({ fileOpNotice: null });
  },

  refreshWorkspace() {
    set((state) => ({ refreshToken: state.refreshToken + 1 }));
    void get().refreshGit();
  },

  setExpanded(workspaceId, paths) {
    set((state) => ({ expanded: { ...state.expanded, [workspaceId]: paths } }));
    schedulePersist();
  },

  setReading(key, value) {
    set((state) => ({ reading: { ...state.reading, [key]: value } }));
    schedulePersist();
  },

  getActiveWorkspace() {
    const state = get();
    return state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId) ?? null;
  },

  setWorkspaceError(message) {
    set({ workspaceError: message });
  },

  /**
   * React to a debounced native filesystem batch (read-only: nothing is written
   * back). Always refreshes the tree/git revision; reloads open file tabs only
   * while `settings.autoRefresh` is on, so a reader who pinned a scroll position
   * is never surprised by content moving under them.
   */
  applyFsChange(event) {
    const state = get();
    const changed = new Set(
      (Array.isArray(event.paths) ? event.paths : [])
        .filter((path): path is string => typeof path === "string" && path.length > 0)
        .map((path) => normalizeSlashes(path)),
    );
    if (changed.size === 0) return;

    // One watcher runs per root. `event.workspace` is a canonical root path, so
    // the batch is fanned out to every workspace that owns that root (a group
    // and a standalone folder can share one, and a group owns many).
    const rootKey = pathKey(event.workspace);
    const affected = state.workspaces.filter((workspace) => {
      const roots = rootsOf(workspace);
      if (roots.length > 0) return roots.some((root) => pathKey(root.path) === rootKey);
      return pathKey(workspace.path) === rootKey || workspace.id === event.workspace;
    });
    if (affected.length === 0) return;
    const affectedIds = new Set(affected.map((workspace) => workspace.id));

    const autoRefresh = state.settings.autoRefresh;
    const changedList = Array.from(changed).slice(0, 200);
    const now = Date.now();

    set((previous) => {
      const tabs = previous.tabs.map((tab) => {
        if (!affectedIds.has(tab.workspaceId) || tab.target.kind !== "file") return tab;
        const workspace = previous.workspaces.find((item) => item.id === tab.workspaceId);
        const rootPath = workspace ? rootPathForFile(workspace, tab.target.path) : event.workspace;
        // Only react to tabs that live under the root that reported the change.
        if (pathKey(rootPath) !== rootKey) return tab;
        const relPath = normalizeSlashes(relativePath(rootPath, tab.target.path));
        if (!changed.has(relPath) && !changed.has(normalizeSlashes(tab.target.path))) return tab;
        // Unsaved edits win: never reload a dirty tab underneath the writer.
        // Mark it stale instead so the editor can offer Reload / Overwrite.
        if (tab.dirty) return tab.externalChange ? tab : { ...tab, externalChange: true };
        if (!autoRefresh) return tab;
        return { ...tab, reloadToken: (tab.reloadToken ?? 0) + 1, externalChange: false };
      });
      const fsRevision = { ...previous.fsRevision };
      const fsChangedAt = { ...previous.fsChangedAt };
      const fsChangedPaths = { ...previous.fsChangedPaths };
      for (const workspace of affected) {
        fsRevision[workspace.id] = (fsRevision[workspace.id] ?? 0) + 1;
        fsChangedAt[workspace.id] = now;
        fsChangedPaths[workspace.id] = changedList;
      }
      return {
        tabs,
        fsRevision,
        fsChangedAt,
        fsChangedPaths,
        // A dirty tab is a conflict, not a silent reload: skip the "updated" toast.
        fsNotice: autoRefresh && tabs.some((tab, index) => tab !== previous.tabs[index]) ? now : previous.fsNotice,
      };
    });

    // The tree revision is enough for files; git needs a fresh status pass.
    for (const workspace of affected) {
      if (workspace.isGit || workspace.kind === "workspace") void get().refreshGit(workspace.id);
    }
  },

  dismissFsNotice() {
    if (get().fsNotice === null) return;
    set({ fsNotice: null });
  },

  async persistNow(force = false) {
    if (!force && !persistPending && persistTimer === null) return;
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
      persistTimer = null;
    }
    persistPending = false;
    const state = get();
    const session: PersistedSession = {
      activeWorkspaceId: state.activeWorkspaceId,
      tabs: state.tabs.map((tab) => ({ workspaceId: tab.workspaceId, target: tab.target, pinned: tab.pinned })),
      activeTabByWorkspace: state.activeTabByWorkspace,
      expanded: state.expanded,
      reading: state.reading,
      sidebarView: state.sidebarView,
      sidebarOpen: state.sidebarOpen,
      outlineOpen: state.outlineOpen,
      terminalOpen: state.terminalOpen,
    };
    const payload: PersistedState = {
      settings: state.settings,
      workspaces: state.workspaces,
      session,
    };
    // Serialise saves: overlapping async IPC calls could otherwise race on the same temp file.
    saveChain = saveChain.then(async () => {
      try {
        await api.stateSave(payload);
      } catch {
        // Persisting state is best-effort.
      }
    });
    await saveChain;
  },
}));

function targetHasPath(target: TabTarget): target is Extract<TabTarget, { kind: "file" | "git-diff" }> {
  return target.kind === "file" || target.kind === "git-diff";
}
