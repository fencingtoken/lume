import { create } from "zustand";
import type {
  AppSettings,
  ClipboardItem,
  CompareFileRef,
  CompareFileSelection,
  DraftNotice,
  FileClipboard,
  FileNode,
  FileOpNotice,
  FsChangeEvent,
  GitCommitResult,
  GitInfo,
  GitStatusEntry,
  Language,
  PaneFocus,
  PersistedDraft,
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
import {
  api,
  createWorkspaceSpec,
  pickFile,
  pickFolder,
  pickSaveFile,
  pickWorkspaceFile,
  readWorkspaceSpec,
  updateWorkspaceSpec,
} from "@/lib/ipc";
import { translate } from "@/i18n";
import { isTauri, nativeDialogTitle } from "@/lib/platform";
import { WATCH_PATH_CAP } from "@/lib/watcherLimits";
import { DEFAULT_SESSION, DEFAULT_SETTINGS } from "@/lib/defaults";
import { baseName, dirName, normalizeSlashes, relativePath } from "@/lib/path";
import {
  DRAFT_MAX_BYTES,
  DRAFT_TOTAL_MAX_BYTES,
  draftByteLength,
  draftKeyFor,
  normalizePersistedDrafts,
  tabDraftKey,
} from "@/lib/drafts";
import { requestExplorerFocus } from "@/features/explorer/focus";
import { isRestorableTarget, keepsScheduledWrite, stableGitInfo, stableGitStatus } from "@/store/storeHelpers";

export interface WorkspaceCreateFolder {
  path: string;
  name: string;
}

export interface WorkspaceCreateDraft {
  folders: WorkspaceCreateFolder[];
  name: string;
  savePath: string;
}

/** Programmatic search for the sidebar panel (Find All References). */
export interface SearchRequest {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  /** Include glob such as "*.go"; empty for no filter. */
  include: string;
  /** Tells repeated requests for the same text apart. */
  token: number;
}

interface OpenFileOptions {
  line?: number;
  /**
   * 1-based character column on `line`. The viewer selects the identifier
   * there (definition jumps); ignored without a line.
   */
  column?: number;
  preview?: boolean;
  workspaceId?: string;
  /** Read-only source outside the workspace roots (dependency/stdlib). */
  external?: boolean;
}

interface AppState {
  hydrated: boolean;
  bootError: string | null;
  workspaceError: string | null;
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  tabs: Tab[];
  activeTabId: string | null;
  /**
   * Tab rendered in the secondary split pane. It is always a different tab
   * from `activeTabId` and always belongs to the active workspace; the store
   * normalises it after every mutation (see the subscription at the bottom).
   * Runtime-only: the split itself is not restored across launches.
   */
  secondaryTabId: string | null;
  /** Pane that owns the focused context (outline, save-from-menu). */
  focusedPane: PaneFocus;
  /**
   * Width share of the secondary pane, 0.25–0.75. Persisted in localStorage
   * (not in the session blob) so the divider keeps its place across launches.
   */
  splitRatio: number;
  activeTabByWorkspace: Record<string, string>;
  expanded: Record<string, string[]>;
  reading: Record<string, number>;
  /**
   * The file picked with "Select for Compare". VS Code semantics: at most one
   * per workspace, cleared on workspace switch/close and before opening a
   * comparison. Never persisted across launches.
   */
  compareSelection: CompareFileSelection | null;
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
  /** Bumped only by .git metadata changes (HEAD/index/refs), not every file event. */
  gitMetadataVersion: number;
  refreshToken: number;
  searchFocusToken: number;
  /** Pending request the search panel applies and runs, then clears. */
  searchRequest: SearchRequest | null;
  /** Monotonic per-workspace filesystem revision; tree/index reload when it changes. */
  fsRevision: Record<string, number>;
  /** Last time an external change was observed for a workspace (ms epoch). */
  fsChangedAt: Record<string, number>;
  /** Workspace-relative paths from the last batch, for debugging and stale hints. */
  fsChangedPaths: Record<string, string[]>;
  /** Timestamp of the last "File updated" toast; null when nothing is showing. */
  fsNotice: number | null;
  /**
   * Unsaved editor drafts, keyed by runtime tab id. Switching tabs unmounts the
   * viewer, so the draft is what lets an edit survive a tab switch. A debounced
   * copy is also written to the persisted state file (keyed by stable file
   * identity, see PersistedDraft) so a crash or relaunch can restore it.
   */
  drafts: Record<string, string>;
  /** Transient toast for restored drafts / drafts skipped by the size caps. */
  draftNotice: DraftNotice | null;

  init: () => Promise<void>;
  addWorkspace: (path: string) => Promise<Workspace | null>;
  addWorkspaceInteractive: () => Promise<void>;
  /** ⌘⇧O: system file picker → standalone workspace + tab (no tree/readme/git). */
  openFileInteractive: () => Promise<void>;
  /** Open a known file path as (or reuse) a standalone file workspace. */
  openStandaloneFile: (path: string) => Promise<void>;
  /** ⌘⌥O: parse a .code-workspace file and open ONE multi-root workspace group. */
  openWorkspaceFileInteractive: () => Promise<void>;
  /** Mount an existing spec path (used by the picker and the create wizard). */
  openWorkspaceSpecPath: (path: string) => Promise<void>;
  /** In-progress "Open Folder as Workspace" wizard. */
  workspaceCreate: WorkspaceCreateDraft | null;
  openFolderAsWorkspaceInteractive: () => Promise<void>;
  closeWorkspaceCreate: () => void;
  finishWorkspaceCreate: (
    folders: WorkspaceCreateFolder[],
    name: string,
    savePath: string,
  ) => Promise<void>;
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
  /** Mark one file as the left side of the next comparison. */
  selectForCompare: (file: CompareFileSelection) => void;
  /** Drop the pending selection (optionally only when it belongs to a workspace). */
  clearCompareSelection: (workspaceId?: string) => void;
  /** Open (or focus) a read-only two-file comparison tab. */
  openFileCompare: (left: CompareFileRef, right: CompareFileRef, workspaceId?: string) => void;
  closeTab: (id: string) => Promise<void>;
  closeOtherTabs: (id: string) => Promise<void>;
  /** Mark a tab dirty / clean. No-op when the flag already matches. */
  setTabDirty: (tabId: string, dirty: boolean) => void;
  /** Clear the dirty flag and remember the mtime of the saved version. */
  markTabSaved: (tabId: string, mtime: number) => void;
  /**
   * Remember the mtime of the version an editor loaded, without touching the
   * dirty flag. It is the baseline for optimistic saves and rides along with a
   * persisted draft so a restart can still detect an external change.
   */
  setTabMtime: (tabId: string, mtime: number) => void;
  /** Ask the active editor for a tab to save (increments saveToken). */
  requestSave: (tabId: string) => void;
  /** Ask every dirty text tab in the active workspace to save. */
  requestSaveAll: () => void;
  /** Flag (or clear) an on-disk change on a tab that has unsaved edits. */
  setTabExternalChange: (tabId: string, externalChange: boolean) => void;
  /** Clear a one-shot search line target after the viewer has revealed it. */
  consumeLineTarget: (tabId: string) => void;
  /** Ask every mounted explorer tree to expand loaded directories recursively. */
  expandAllToken: number;
  requestExpandAll: () => void;
  /** Keep the latest unsaved editor text so a tab switch cannot lose it. */
  setTabDraft: (tabId: string, text: string) => void;
  clearTabDraft: (tabId: string) => void;
  dismissDraftNotice: () => void;
  closeAllTabs: () => Promise<void>;
  activateTab: (id: string) => void;
  /**
   * Show `tabId` in the secondary pane. Rejects unknown tabs and the active
   * tab itself (both panes never show the same file); with no active tab it
   * simply activates the target instead.
   */
  openInSplit: (tabId: string) => void;
  /**
   * Command-palette form of open-to-side: with no split yet, the active tab
   * moves to the secondary pane and its left neighbour becomes primary; when a
   * split is already open the two panes swap.
   */
  openActiveInSplit: () => void;
  /** Close the secondary pane; the tab itself stays open in the tab bar. */
  closeSplit: () => void;
  /** Swap the primary and secondary tabs without closing either. */
  swapPanes: () => void;
  /** Move the focused-pane marker (outline and save commands follow it). */
  setFocusedPane: (pane: PaneFocus) => void;
  /** Clamp to 25–75% and persist the divider position in localStorage. */
  setSplitRatio: (ratio: number) => void;
  /** Save the focused pane's tab, used by the palette / native menu. */
  requestSaveFocused: () => void;
  pinTab: (id: string) => void;
  reorderTab: (id: string, toIndex: number) => void;
  updateSettings: (patch: Partial<AppSettings>) => void;
  resetSettings: () => void;
  setSidebarView: (view: SidebarView) => void;
  /** Show the search view pre-filled with `request` and run it. */
  requestSearch: (request: Omit<SearchRequest, "token">) => void;
  /** Clear a request the panel has applied (ignored for a newer token). */
  consumeSearchRequest: (token: number) => void;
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
  /** Last create/rename/move/trash/clipboard notice, rendered by the explorer. */
  fileOpNotice: FileOpNotice | null;
  dismissFileOpNotice: () => void;
  /**
   * Explorer copy/cut buffer. In-memory only: it is never persisted and never
   * written to the system clipboard (it holds file paths, not text).
   */
  clipboard: FileClipboard | null;
  /** Put entries on the clipboard in copy mode; the sources stay in place. */
  copySelection: (items: ClipboardItem[]) => void;
  /** Put entries on the clipboard in cut mode; pasting moves them. */
  cutSelection: (items: ClipboardItem[]) => void;
  /**
   * Paste the clipboard into `targetDir`. Copy mode never overwrites a file:
   * a conflicting name becomes "name copy", "name copy 2"…; cut mode moves
   * through the existing rename rules, so an existing target name is refused.
   * Returns the first new entry (or null when empty / failed) and never opens it.
   */
  pasteClipboard: (targetDir: string, options?: FileOpOptions) => Promise<FileNode | null>;
  /** Copy `item` next to itself under a generated "copy" name. */
  duplicateSelection: (item: ClipboardItem, options?: FileOpOptions) => Promise<FileNode | null>;
  clearClipboard: () => void;
  persistNow: (force?: boolean) => Promise<void>;
}

/** One-entry clipboard payload for an explorer row. */
export function clipboardItemFor(
  node: Pick<FileNode, "path" | "relPath" | "name" | "kind">,
  workspaceId: string,
  rootPath: string,
): ClipboardItem {
  return {
    path: node.path,
    relPath: node.relPath,
    name: node.name,
    kind: node.kind === "dir" ? "dir" : "file",
    workspaceId,
    rootPath,
  };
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
    markdownDefaultMode:
      settings.markdownDefaultMode === "edit" ? "edit" : "preview",
  };
}

let persistTimer: number | null = null;
/** Deadline (ms epoch) and requested delay of the scheduled write. */
let persistDueAt = 0;
let persistDelay = 0;
let persistPending = false;
/**
 * Set once init() has applied the saved session. Until then the store holds
 * defaults, and writing them (a shortcut or quit while a slow volume delays the
 * boot, a boot that failed) would replace the saved workspaces and tabs.
 */
let sessionLoaded = false;
let saveChain: Promise<void> = Promise.resolve();
const gitRequests: Record<string, number> = {};

const PERSIST_DELAY = 700;
/** LocalStorage key for the split-view divider position (0.25–0.75). */
export const SPLIT_RATIO_KEY = "lume.split.ratio";
export const SPLIT_RATIO_MIN = 0.25;
export const SPLIT_RATIO_MAX = 0.75;

/** Clamp any divider value into the supported 25–75% band. */
export function clampSplitRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, value));
}

/** Restore the last divider position; missing/broken storage falls back to 50%. */
function readSplitRatio(): number {
  try {
    const raw = Number.parseFloat(window.localStorage.getItem(SPLIT_RATIO_KEY) ?? "");
    return Number.isFinite(raw) ? clampSplitRatio(raw) : 0.5;
  } catch {
    return 0.5;
  }
}

/** Persisting the divider preference is best effort, like the diff ratio. */
function persistSplitRatio(value: number): void {
  try {
    window.localStorage.setItem(SPLIT_RATIO_KEY, String(clampSplitRatio(value)));
  } catch {
    // Ignore storage failures (private mode / disabled storage).
  }
}
/** Typing is bursty, so an unsaved draft gets a shorter quiet period (~400 ms). */
const DRAFT_PERSIST_DELAY = 400;
/** Clearing a draft must reach the state file quickly so a crash cannot resurrect it. */
const DRAFT_FLUSH_DELAY = 60;

/** Most recent draft edit per runtime tab id, used for `updatedAt` in the payload. */
const draftEditedAt: Record<string, number> = {};
let draftNoticeKey: string | null = null;
// Monotonic id for search requests; never reset, so a stale token can not
// clear a newer request.
let searchRequestSeq = 0;

function schedulePersist(delay = PERSIST_DELAY): void {
  persistPending = true;
  const due = Date.now() + delay;
  if (persistTimer !== null) {
    // A 60 ms draft flush must not wait for a later 700 ms UI-state request.
    if (keepsScheduledWrite({ delay: persistDelay, dueAt: persistDueAt }, delay, due)) return;
    window.clearTimeout(persistTimer);
  }
  persistDueAt = due;
  persistDelay = delay;
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    void useAppStore.getState().persistNow();
  }, delay);
}

/**
 * Publish a draft toast at most once per distinct payload. Dismissing it does
 * not make the next persist show it again; a changed overflow count does.
 */
function publishDraftNotice(notice: DraftNotice): void {
  const key = notice.kind + ":" + notice.count + ":" + ("limit" in notice ? notice.limit : "");
  if (key === draftNoticeKey) return;
  draftNoticeKey = key;
  useAppStore.setState({ draftNotice: notice });
}

function tabIdFor(target: TabTarget): string {
  if (target.kind === "file") return "file:" + target.path;
  if (target.kind === "commit") {
    // Two roots of one workspace can both contain the same commit id, so a
    // multi-root commit tab is keyed by its root as well.
    return "commit:" + (target.rootPath ? target.rootPath + ":" : "") + target.commitId;
  }
  if (target.kind === "file-diff") {
    // Order matters: A-vs-B and B-vs-A are different sides of the same pair.
    return "file-diff:" + target.left.path + "\u0000" + target.right.path;
  }
  return "diff:" + (target.commitId ?? "wt") + ":" + target.path;
}

/** The valid secondary tab, or null when no usable split exists. */
export function splitTabOf(
  state: Pick<AppState, "tabs" | "activeTabId" | "secondaryTabId" | "activeWorkspaceId">,
): Tab | null {
  const { secondaryTabId, activeTabId, tabs } = state;
  if (!secondaryTabId || secondaryTabId === activeTabId) return null;
  const tab = tabs.find((item) => item.id === secondaryTabId);
  if (!tab) return null;
  const active = activeTabId ? tabs.find((item) => item.id === activeTabId) : null;
  if (!active || active.workspaceId !== tab.workspaceId) return null;
  if (state.activeWorkspaceId !== tab.workspaceId) return null;
  return tab;
}

/**
 * Tab that owns the focused context. The primary pane is the active tab; the
 * secondary pane's tab wins while it has focus, so the outline and save
 * commands follow the pane the user last touched.
 */
export function focusedTabIdOf(
  state: Pick<AppState, "tabs" | "activeTabId" | "secondaryTabId" | "focusedPane">,
): string | null {
  if (state.focusedPane === "secondary" && state.secondaryTabId) {
    if (state.tabs.some((tab) => tab.id === state.secondaryTabId)) return state.secondaryTabId;
  }
  return state.activeTabId;
}

/**
 * Repair the split invariant after any state mutation: the secondary tab must
 * exist, differ from the active tab and belong to the active workspace. When
 * it fails, the split closes and focus returns to the primary pane. Returns
 * null when the state is already valid (the common case).
 */
function normalizeSplitPatch(
  state: AppState,
): Pick<AppState, "secondaryTabId" | "focusedPane"> | null {
  const active = state.activeTabId
    ? state.tabs.find((tab) => tab.id === state.activeTabId)
    : null;
  const secondary = splitTabOf(state);
  const valid = Boolean(active && secondary && secondary.id !== active.id);
  const secondaryTabId = valid ? (secondary as Tab).id : null;
  const focusedPane: PaneFocus = secondaryTabId ? state.focusedPane : "primary";
  if (secondaryTabId === state.secondaryTabId && focusedPane === state.focusedPane) return null;
  return { secondaryTabId, focusedPane };
}

/** Tab label for a comparison: names only; paths live in the tooltip/subtitle. */
function compareTitle(target: Extract<TabTarget, { kind: "file-diff" }>): string {
  return target.left.name + " ↔ " + target.right.name;
}

function compareSubtitle(target: Extract<TabTarget, { kind: "file-diff" }>): string {
  const leftDir = dirName(target.left.relPath);
  const rightDir = dirName(target.right.relPath);
  const describe = (dir: string, name: string) => (dir && dir !== name ? dir : "");
  const parts = [describe(leftDir, target.left.relPath), describe(rightDir, target.right.relPath)].filter(
    Boolean,
  );
  return parts.length > 0 ? "Compare · " + parts.join(" ↔ ") : "Compare";
}

function buildTab(workspaceId: string, target: TabTarget, pinned: boolean, preview: boolean): Tab {
  const path = target.kind === "file" ? target.path : target.kind === "git-diff" ? target.path : "";
  return {
    id: tabIdFor(target),
    workspaceId,
    target,
    title:
      target.kind === "commit"
        ? target.commitId.slice(0, 7)
        : target.kind === "file-diff"
          ? compareTitle(target)
          : baseName(path),
    subtitle:
      target.kind === "commit"
        ? "Commit"
        : target.kind === "file-diff"
          ? compareSubtitle(target)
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

const README_NAMES = ["README.md", "readme.md", "Readme.md", "README.markdown"];
const DOCS_README_NAMES = ["README.md", "readme.md"];

/**
 * README to show for a newly opened folder: one at the root, else in docs/.
 * Listing one or two folders stays cheap on a huge tree, where the capped file
 * index this used to walk could also end before reaching the root README.
 */
async function findReadme(root: string, ignore: string[]): Promise<string | null> {
  const fileNames = (nodes: FileNode[]) =>
    new Set(nodes.filter((node) => node.kind !== "dir").map((node) => node.name));
  const top = await api.listDir(root, "", ignore, false);
  const topNames = fileNames(top);
  const atRoot = README_NAMES.find((name) => topNames.has(name));
  if (atRoot) return atRoot;
  if (!top.some((node) => node.kind === "dir" && node.name === "docs")) return null;
  const docs = fileNames(await api.listDir(root, "docs", ignore, false));
  const inDocs = DOCS_README_NAMES.find((name) => docs.has(name));
  return inDocs ? "docs/" + inDocs : null;
}

/** Paths from persisted state and native dialogs can differ only by a trailing slash. */
function pathKey(path: string): string {
  return normalizeSlashes(path).replace(/\/+$/, "");
}

/**
 * Confirm discarding unsaved edits. Closing a tab (or quitting) is the only
 * moment Lume throws local work away, so it always asks first.
 */
async function confirmDiscardTabs(tabs: Tab[]): Promise<boolean> {
  const dirty = tabs.filter((tab) => tab.dirty);
  if (dirty.length === 0) return true;
  const language = useAppStore.getState().settings.language;
  const message =
    dirty.length === 1
      ? translate(language, "edit.unsavedClose", { name: dirty[0].title })
      : translate(language, "edit.unsavedCloseMany", { count: dirty.length });
  // window.confirm() uses the WebView's native button labels, which stay
  // English even when the UI is Chinese. Prefer the Tauri dialog with explicit
  // localized labels; keep the browser fallback for mock/e2e.
  if (isTauri) {
    try {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      return await confirm(message, {
        title: "Lume",
        kind: "warning",
        okLabel: translate(language, "common.confirm"),
        cancelLabel: translate(language, "common.cancel"),
      });
    } catch {
      // Fall through to the browser dialog if the native plugin is unavailable.
    }
  }
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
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

/** True when `path` still belongs to a workspace whose owning root is available. */
function draftOwnerAvailable(workspace: Workspace, path: string): boolean {
  if (workspace.available === false) return false;
  const owner = pathOwnerIn(workspace, path);
  if (!owner) return false;
  const root = rootsOf(workspace).find(
    (item) => item.path === owner.rootPath || item.id === owner.rootPath,
  );
  return !root || root.available !== false;
}

interface DraftHydration {
  tabs: Tab[];
  drafts: Record<string, string>;
  restored: number;
  dropped: number;
}

/**
 * Reattach persisted drafts to restored tabs (task-43). A qualifying draft marks
 * its tab dirty and keeps the recorded mtime so a later save still detects an
 * external change; drafts whose tab/path no longer exists, whose workspace or
 * root is gone, or that exceed the caps are dropped.
 */
function hydratePersistedDrafts(
  workspaces: Workspace[],
  tabs: Tab[],
  raw: unknown,
): DraftHydration {
  const records = normalizePersistedDrafts(raw);
  if (records.length === 0) return { tabs, drafts: {}, restored: 0, dropped: 0 };
  const byKey = new Map(records.map((record) => [record.key, record]));
  const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
  const drafts: Record<string, string> = {};
  let total = 0;
  let restored = 0;
  const nextTabs = tabs.map((tab) => {
    const key = tabDraftKey(tab);
    if (!key) return tab;
    const record = byKey.get(key);
    if (!record) return tab;
    const workspace = byId.get(tab.workspaceId);
    if (!workspace || !draftOwnerAvailable(workspace, record.path)) return tab;
    const bytes = draftByteLength(record.text);
    if (bytes > DRAFT_MAX_BYTES || total + bytes > DRAFT_TOTAL_MAX_BYTES) return tab;
    total += bytes;
    restored += 1;
    drafts[tab.id] = record.text;
    return {
      ...tab,
      dirty: true,
      savedMtime: typeof record.savedMtime === "number" ? record.savedMtime : tab.savedMtime,
    };
  });
  return { tabs: nextTabs, drafts, restored, dropped: records.length - restored };
}

interface DraftPayload {
  drafts: PersistedDraft[];
  skippedSize: number;
  skippedTotal: number;
}

/**
 * Serialize the qualifying drafts of the current state. The active tab is
 * written first so it wins the total cap; oversized drafts are skipped (the
 * in-memory draft survives) and reported through a toast by persistNow.
 */
function collectPersistedDrafts(
  state: Pick<AppState, "drafts" | "tabs" | "workspaces" | "activeTabId">,
): DraftPayload {
  const byId = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
  const active = state.activeTabId ? state.tabs.find((tab) => tab.id === state.activeTabId) : null;
  const ordered = active ? [active, ...state.tabs.filter((tab) => tab.id !== active.id)] : state.tabs;
  const drafts: PersistedDraft[] = [];
  let total = 0;
  let skippedSize = 0;
  let skippedTotal = 0;
  for (const tab of ordered) {
    const text = state.drafts[tab.id];
    if (typeof text !== "string" || text.length === 0) continue;
    // Only dirty editable-file tabs carry recoverable drafts; preview, diff,
    // commit, image, PDF, Office and media tabs never do.
    if (!tab.dirty || tab.preview) continue;
    if (tab.target.kind !== "file" || !tab.target.path) continue;
    const workspace = byId.get(tab.workspaceId);
    if (!workspace || !draftOwnerAvailable(workspace, tab.target.path)) continue;
    const bytes = draftByteLength(text);
    if (bytes > DRAFT_MAX_BYTES) {
      skippedSize += 1;
      continue;
    }
    if (total + bytes > DRAFT_TOTAL_MAX_BYTES) {
      skippedTotal += 1;
      continue;
    }
    total += bytes;
    drafts.push({
      key: draftKeyFor(tab.workspaceId, "file", tab.target.path),
      workspaceId: tab.workspaceId,
      kind: "file",
      path: tab.target.path,
      tabId: tab.id,
      text,
      savedMtime: tab.savedMtime,
      updatedAt: draftEditedAt[tab.id] ?? Date.now(),
    });
  }
  for (const id of Object.keys(draftEditedAt)) {
    if (!(id in state.drafts)) delete draftEditedAt[id];
  }
  return { drafts, skippedSize, skippedTotal };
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

/**
 * Reload trees, search and diffs after a git write. refreshWorkspace() would
 * also start a second status pass right after the one the write just awaited.
 */
function bumpRefreshToken(set: StoreSet): void {
  set((state) => ({ refreshToken: state.refreshToken + 1 }));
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

/** Drop a pending compare selection that points inside one of `paths`. */
function pruneCompareSelection(
  selection: CompareFileSelection | null,
  paths: string[],
): CompareFileSelection | null {
  if (!selection) return null;
  for (const path of paths) {
    if (path && isSameOrInside(selection.path, path)) return null;
  }
  return selection;
}

/** Follow a rename/move for the pending compare selection. */
function remapCompareSelection(
  selection: CompareFileSelection | null,
  workspaces: Workspace[],
  fromPath: string,
  toPath: string,
): CompareFileSelection | null {
  if (!selection || !isSameOrInside(selection.path, fromPath)) return selection;
  const nextPath = toPath + selection.path.slice(fromPath.length);
  const workspace = workspaces.find((item) => item.id === selection.workspaceId);
  return {
    ...selection,
    path: nextPath,
    relPath: workspace
      ? relativePath(rootPathForFile(workspace, nextPath), nextPath)
      : selection.relPath,
    name: baseName(nextPath),
  };
}

/** True when a tab shows (or compares) content inside `path`. */
function tabTouchesPath(tab: Tab, path: string): boolean {
  if (tab.target.kind === "file") return isSameOrInside(tab.target.path, path);
  if (tab.target.kind === "file-diff") {
    return (
      isSameOrInside(tab.target.left.path, path) ||
      isSameOrInside(tab.target.right.path, path)
    );
  }
  return false;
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
    const remapCompareSide = (
      ref: CompareFileRef,
      workspaceId: string,
    ): CompareFileRef | null => {
      if (!isSameOrInside(ref.path, path)) return null;
      const nextPath = node.path + ref.path.slice(path.length);
      const owner = state.workspaces.find((item) => item.id === workspaceId);
      return {
        path: nextPath,
        relPath: owner ? relativePath(rootPathForFile(owner, nextPath), nextPath) : ref.relPath,
        name: baseName(nextPath),
      };
    };
    const tabs = state.tabs.map((tab) => {
      if (tab.target.kind === "file-diff") {
        const left = remapCompareSide(tab.target.left, tab.workspaceId);
        const right = remapCompareSide(tab.target.right, tab.workspaceId);
        if (!left && !right) return tab;
        const nextTarget = {
          ...tab.target,
          left: left ?? tab.target.left,
          right: right ?? tab.target.right,
        };
        const nextId = tabIdFor(nextTarget);
        mapping.set(tab.id, nextId);
        return {
          ...tab,
          id: nextId,
          target: nextTarget,
          title: compareTitle(nextTarget),
          subtitle: compareSubtitle(nextTarget),
        };
      }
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
    // The split pane follows its renamed tab; a stale id would close the split.
    const secondaryTabId = (state.secondaryTabId && mapping.get(state.secondaryTabId)) || state.secondaryTabId;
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
      secondaryTabId,
      activeTabByWorkspace,
      drafts,
      reading,
      expanded,
      compareSelection: remapCompareSelection(state.compareSelection, state.workspaces, path, node.path),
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
  // Rename/move remapped the draft to its new identity; persist it promptly.
  schedulePersist(DRAFT_FLUSH_DELAY);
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
    const doomed = state.tabs.filter((tab) => tabTouchesPath(tab, path));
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
    const nextActive = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined;
    for (const [workspaceId, tabId] of Object.entries(state.activeTabByWorkspace)) {
      if (!doomedIds.has(tabId)) continue;
      if (activeTabByWorkspace === state.activeTabByWorkspace) {
        activeTabByWorkspace = { ...state.activeTabByWorkspace };
      }
      // The workspace on screen remembers the neighbour that just became active.
      const remaining =
        nextActive?.workspaceId === workspaceId
          ? nextActive
          : tabs.find((tab) => tab.workspaceId === workspaceId);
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
      compareSelection: pruneCompareSelection(state.compareSelection, [path]),
      ...bumpWorkspaceRevision(state, workspace.id),
      fileOpNotice: { kind: "trashed", name, path },
    };
  });
  const workspace = get().workspaces.find((item) => item.id === target.workspace.id);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  // Deletion closed the tab, so its draft must leave the recovery payload now.
  schedulePersist(DRAFT_FLUSH_DELAY);
}

/** Suffix candidates tried for a conflicting copy name before giving up. */
const COPY_NAME_ATTEMPTS = 50;

/**
 * Name of the n-th copy of `name`: "README.md" → "README copy.md", then
 * "README copy 2.md"; "docs" → "docs copy", "docs copy 2". The extension stays
 * at the end so a copied file keeps its type icon and opens in the same viewer.
 * The suffix comes from i18n (en "copy", zh "副本").
 */
function copyNameFor(name: string, index: number, suffix: string): string {
  const dot = name.lastIndexOf(".");
  const hasExtension = dot > 0 && dot < name.length - 1;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const extension = hasExtension ? name.slice(dot) : "";
  const label = index === 0 ? stem + " " + suffix : stem + " " + suffix + " " + (index + 1);
  return label + extension;
}

/** Native file-op failure text in the UI language (mirrors the dialog mapping). */
function localizeFileOpError(language: Language, error: unknown): string {
  const message = errorMessage(error);
  if (message.includes("已存在")) return translate(language, "file.exists");
  if (message.includes(".git")) return translate(language, "file.reserved");
  if (message.includes("根目录")) return translate(language, "file.rootProtected");
  if (message.includes("outside")) return translate(language, "file.outsideScope");
  if (message.includes("自身")) return translate(language, "file.copyIntoSelf");
  if (message.includes("目标文件夹不存在")) return translate(language, "file.notFolder");
  return message;
}

/** Label for a copy/cut toast: the single entry's name, or a count. */
function clipboardLabel(language: Language, items: ClipboardItem[]): string {
  if (items.length === 1) return items[0].name;
  return translate(language, "file.itemCount", { count: items.length });
}

/**
 * Copy one entry into `targetDir`, trying the original name first and then
 * "name copy", "name copy 2"… The backend stays the source of truth for name
 * conflicts (it also refuses roots, `.git` and self-descendants), so a "已存在"
 * error simply advances to the next candidate instead of guessing from a
 * possibly filtered directory listing.
 */
async function copyWithUniqueName(
  item: ClipboardItem,
  targetDir: string,
  suffix: string,
): Promise<FileNode> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= COPY_NAME_ATTEMPTS; attempt += 1) {
    const name = attempt === 0 ? null : copyNameFor(item.name, attempt - 1, suffix);
    try {
      return await api.copyPath(item.path, targetDir, name);
    } catch (error) {
      lastError = error;
      if (!errorMessage(error).includes("已存在")) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("COPY_NAME_CONFLICT");
}

/** Refresh git + persistence after a clipboard write touched `workspaceId`. */
async function refreshAfterClipboardOp(get: StoreGet, workspaceId: string): Promise<void> {
  const workspace = get().workspaces.find((item) => item.id === workspaceId);
  if (workspace?.isGit || workspace?.kind === "workspace") void get().refreshGit(workspace.id);
  schedulePersist();
}

/** Failure toast for a clipboard action; the UI never has to catch. */
function clipErrorNotice(language: Language, path: string, error: unknown): Partial<AppState> {
  return {
    fileOpNotice: {
      kind: "error",
      name: "",
      path,
      message: localizeFileOpError(language, error),
    },
  };
}

/** Paste the clipboard into a folder; see `pasteClipboard` on the store. */
async function pasteClipboardInto(
  get: StoreGet,
  set: StoreSet,
  targetDir: string,
  options?: FileOpOptions,
): Promise<FileNode | null> {
  const before = get();
  const clipboard = before.clipboard;
  if (!clipboard || clipboard.items.length === 0) return null;
  const language = before.settings.language;

  let target: { workspace: Workspace; rootPath: string };
  try {
    target = fileOpTarget(before, targetDir, options?.workspaceId);
  } catch (error) {
    set(clipErrorNotice(language, targetDir, error));
    return null;
  }

  try {
    if (clipboard.mode === "copy") {
      const suffix = translate(language, "file.copySuffix");
      const nodes: FileNode[] = [];
      for (const item of clipboard.items) {
        nodes.push(await copyWithUniqueName(item, targetDir, suffix));
      }
      const first = nodes[0] ?? null;
      set((state) => {
        const workspace =
          state.workspaces.find((item) => item.id === target.workspace.id) ?? target.workspace;
        return {
          expanded: expandPathIn(state.expanded, workspace, targetDir),
          ...bumpWorkspaceRevision(state, workspace.id),
          fileOpNotice: first ? { kind: "pasted", name: first.name, path: first.path } : null,
        };
      });
      if (first) requestExplorerFocus(first.path);
      await refreshAfterClipboardOp(get, target.workspace.id);
      return first;
    }

    // Cut: move through the existing rename path so open tabs, drafts and
    // reading positions follow the entry. Cross-workspace cuts are refused:
    // the moved tab's relative path would no longer belong to its workspace.
    if (clipboard.items.some((item) => item.workspaceId !== target.workspace.id)) {
      throw new Error(translate(language, "file.cutCrossWorkspace"));
    }
    let created: FileNode | null = null;
    for (const item of clipboard.items) {
      const node = await get().renamePath(
        item.path,
        joinChildPath(targetDir, item.name),
        { workspaceId: target.workspace.id },
      );
      created ??= node;
    }
    set({ clipboard: null });
    if (created) requestExplorerFocus(created.path);
    return created;
  } catch (error) {
    set(clipErrorNotice(get().settings.language, targetDir, error));
    return null;
  }
}

/** Copy an entry beside itself under a generated "copy" name. */
async function duplicateClipboardItem(
  get: StoreGet,
  set: StoreSet,
  item: ClipboardItem,
  options?: FileOpOptions,
): Promise<FileNode | null> {
  const before = get();
  const parent = dirName(item.path);
  try {
    const suffix = translate(before.settings.language, "file.copySuffix");
    const node = await copyWithUniqueName(item, parent, suffix);
    const target = fileOpTarget(before, parent, options?.workspaceId ?? item.workspaceId);
    set((state) => {
      const workspace =
        state.workspaces.find((entry) => entry.id === target.workspace.id) ?? target.workspace;
      return {
        expanded: expandPathIn(state.expanded, workspace, parent),
        ...bumpWorkspaceRevision(state, workspace.id),
        fileOpNotice: { kind: "duplicated", name: node.name, path: node.path },
      };
    });
    requestExplorerFocus(node.path);
    await refreshAfterClipboardOp(get, target.workspace.id);
    return node;
  } catch (error) {
    set(clipErrorNotice(get().settings.language, item.path, error));
    return null;
  }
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
  if (tab.target.kind === "file-diff") {
    return under(tab.target.left.path) || under(tab.target.right.path);
  }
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
/** Pick the default .code-workspace location from the selected roots. */
export function defaultWorkspaceSavePath(folders: { path: string }[], name: string): string {
  const dirs = folders.map((folder) => dirName(folder.path)).filter(Boolean);
  const first = dirs[0] ?? "/";
  let parts = first.split("/").filter(Boolean);
  for (const dir of dirs.slice(1)) {
    const other = dir.split("/").filter(Boolean);
    let keep = 0;
    while (keep < parts.length && keep < other.length && parts[keep] === other[keep]) keep += 1;
    parts = parts.slice(0, keep);
  }
  const parent = parts.length > 0 ? "/" + parts.join("/") : first;
  const base = name.trim().replace(/[\\/:*?"<>|]+/g, "-").replace(/\.code-workspace$/i, "") || "workspace";
  return parent.replace(/\/+$/, "") + "/" + base + ".code-workspace";
}
/** Workspace title: explicit spec name, else the spec basename without its extension. */
function specDisplayName(specPath: string | undefined, explicit?: string | null): string {
  const named = explicit?.trim();
  if (named) return named;
  const file = baseName(specPath ?? "");
  return file.replace(/\.code-workspace$/i, "") || "workspace";
}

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

// A full watcher batch (WATCH_PATH_CAP paths) may have dropped the paths of
// open files. Their tabs are then compared with the disk instead.
/** Quiet period after the last capped batch, and the longest wait during churn. */
const CAPPED_RECHECK_DELAY = 400;
const CAPPED_RECHECK_MAX_WAIT = 3000;
/** Concurrent disk reads of one re-check pass. */
const CAPPED_RECHECK_READS = 4;
const cappedRechecks = new Map<string, { timer: number; since: number }>();
let cappedRecheckChain: Promise<void> = Promise.resolve();

/**
 * Re-check the open file tabs under the watched root `rootKey` after a capped
 * batch. A checkout arrives as several capped batches, so this waits until they
 * settle (reloaded viewers have recorded their new mtime by then) but never
 * longer than CAPPED_RECHECK_MAX_WAIT while the churn continues.
 */
function scheduleCappedRecheck(get: StoreGet, set: StoreSet, rootKey: string): void {
  const now = Date.now();
  const pending = cappedRechecks.get(rootKey);
  if (pending) window.clearTimeout(pending.timer);
  const since = pending?.since ?? now;
  const delay = Math.max(0, Math.min(CAPPED_RECHECK_DELAY, since + CAPPED_RECHECK_MAX_WAIT - now));
  const timer = window.setTimeout(() => {
    cappedRechecks.delete(rootKey);
    cappedRecheckChain = cappedRecheckChain
      .then(() => recheckOpenTabs(get, set, rootKey))
      .catch(() => undefined);
  }, delay);
  cappedRechecks.set(rootKey, { timer, since });
}

/**
 * Compare the open file tabs below `rootKey` with the disk. Only tabs whose
 * viewer recorded the mtime it loaded can be judged: a changed mtime reloads a
 * clean tab (auto refresh) or flags a dirty one, like a listed path does.
 * fs_read_file reads at most 64 KiB for a 1-byte budget, the cheapest stat the
 * IPC offers; unreadable files are left alone.
 */
async function recheckOpenTabs(get: StoreGet, set: StoreSet, rootKey: string): Promise<void> {
  const state = get();
  const autoRefresh = state.settings.autoRefresh;
  const byId = new Map(state.workspaces.map((workspace) => [workspace.id, workspace]));
  const candidates: { tab: Tab; path: string }[] = [];
  for (const tab of state.tabs) {
    if (tab.target.kind !== "file" || tab.external || tab.savedMtime === undefined) continue;
    if (!tab.dirty && !autoRefresh) continue;
    const path = tab.target.path;
    const workspace = byId.get(tab.workspaceId);
    if (!workspace || !isSameOrInside(pathKey(path), rootKey)) continue;
    if (pathKey(rootPathForFile(workspace, path)) === rootKey) candidates.push({ tab, path });
  }
  if (candidates.length === 0) return;
  // A few reads at a time: many open tabs must not flood the blocking pool.
  const mtimes: (number | null)[] = candidates.map(() => null);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < candidates.length) {
      const index = nextIndex++;
      mtimes[index] = await api.readFile(candidates[index].path, 1).then((file) => file.mtime, () => null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CAPPED_RECHECK_READS, candidates.length) }, worker));
  const changed = new Map<string, { tab: Tab; mtime: number }>();
  candidates.forEach(({ tab }, index) => {
    const mtime = mtimes[index];
    if (typeof mtime === "number" && mtime !== tab.savedMtime) changed.set(tab.id, { tab, mtime });
  });
  if (changed.size === 0) return;
  set((current) => {
    let touched = false;
    let reloaded = false;
    const tabs = current.tabs.map((tab) => {
      const hit = changed.get(tab.id);
      // A tab saved, reloaded or re-read while the disk was checked waits for
      // the next batch instead of acting on a stale comparison.
      if (!hit || tab.savedMtime !== hit.tab.savedMtime || tab.reloadToken !== hit.tab.reloadToken) {
        return tab;
      }
      if (tab.dirty) {
        if (tab.externalChange) return tab;
        touched = true;
        return { ...tab, externalChange: true };
      }
      if (!current.settings.autoRefresh) return tab;
      touched = true;
      reloaded = true;
      // Recording the disk mtime keeps a tab whose viewer is not mounted from
      // reloading again on every later capped batch.
      return { ...tab, reloadToken: (tab.reloadToken ?? 0) + 1, externalChange: false, savedMtime: hit.mtime };
    });
    if (!touched) return current;
    return { tabs, fsNotice: reloaded ? Date.now() : current.fsNotice };
  });
}

export const useAppStore = create<AppState>()((set, get) => ({
  hydrated: false,
  bootError: null,
  workspaceError: null,
  workspaceCreate: null,
  workspaces: [],
  activeWorkspaceId: null,
  tabs: [],
  activeTabId: null,
  secondaryTabId: null,
  expandAllToken: 0,
  focusedPane: "primary",
  splitRatio: readSplitRatio(),
  activeTabByWorkspace: {},
  expanded: {},
  reading: {},
  compareSelection: null,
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
  gitMetadataVersion: 0,
  refreshToken: 0,
  searchFocusToken: 0,
  searchRequest: null,
  fsRevision: {},
  fsChangedAt: {},
  fsChangedPaths: {},
  fsNotice: null,
  fileOpNotice: null,
  clipboard: null,
  drafts: {},
  draftNotice: null,

  async init() {
    // Saving starts once the persisted state has been applied (sessionLoaded
    // below). state_load answers defaults for a missing file and for one that
    // does not parse (moved aside as state.json.bak), so those boots save as
    // usual; per-workspace workspace_open failures are caught while validating.
    // Only an I/O failure leaves the saved file unread: saving stays off then,
    // and the boot error says so.
    let persisted: Awaited<ReturnType<typeof api.stateLoad>>;
    try {
      persisted = await api.stateLoad();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      set({
        hydrated: true,
        bootError: detail + " " + translate(get().settings.language, "boot.notSaved"),
        welcomeOpen: true,
      });
      return;
    }
    try {
      const settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(persisted.settings ?? {}) });
      // The state file stores opaque JSON: drop entries that are not workspace
      // records instead of failing the whole boot on one bad value.
      const rawWorkspaces = (Array.isArray(persisted.workspaces) ? persisted.workspaces : []).filter(
        (workspace): workspace is Workspace =>
          typeof workspace?.id === "string" && typeof workspace.path === "string",
      );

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
              name:
                base.name && base.name !== baseName(base.specPath ?? "")
                  ? base.name
                  : specDisplayName(base.specPath, undefined),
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
      const restoredIds = new Set<string>();
      for (const stored of Array.isArray(session.tabs) ? session.tabs : []) {
        if (!stored?.target || !validWorkspaceIds.has(stored.workspaceId)) continue;
        if (!isRestorableTarget(stored.target)) continue;
        const tab = buildTab(stored.workspaceId, stored.target, Boolean(stored.pinned), false);
        // Two entries for one target would share a runtime id (and a React key).
        if (restoredIds.has(tab.id)) continue;
        restoredIds.add(tab.id);
        tabs.push(tab);
      }

      // Crash-safe drafts (task-43): reattach persisted unsaved text to the tabs
      // that still exist. A restored draft marks its tab dirty and keeps the
      // saved mtime so a later save still detects an external change.
      const restored = hydratePersistedDrafts(workspaces, tabs, (session as PersistedSession).drafts);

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
        tabs: restored.tabs,
        activeTabId,
        activeTabByWorkspace,
        drafts: restored.drafts,
        draftNotice:
          restored.restored > 0 ? { kind: "restored", count: restored.restored } : null,
        expanded: session.expanded ?? {},
        reading: session.reading ?? {},
        sidebarView: session.sidebarView ?? "files",
        sidebarOpen: session.sidebarOpen ?? true,
        outlineOpen: session.outlineOpen ?? settings.showOutline,
        terminalOpen: session.terminalOpen ?? false,
        hydrated: true,
        welcomeOpen: workspaces.length === 0 || !hasSessionWorkspace,
      });
      sessionLoaded = true;

      window.addEventListener("beforeunload", () => {
        void get().persistNow();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") void get().persistNow();
      });

      // Stale draft records (closed tab / removed root / oversized) are dropped
      // from the state file instead of lingering until the next user action.
      if (restored.dropped > 0) void get().persistNow(true);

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
          const readme = await findReadme(workspace.path, ignore);
          // The lookup is async: once the reader has moved on (another
          // workspace, or a file opened meanwhile) the README must not take over.
          const current = get();
          if (
            readme &&
            current.activeWorkspaceId === workspace.id &&
            !current.tabs.some((tab) => tab.workspaceId === workspace.id)
          ) {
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
    try {
      const path = await pickFolder(nativeDialogTitle("打开文件夹", "Open Folder"));
      if (path) await get().addWorkspace(path);
    } catch (error) {
      // Callers fire and forget: a failing dialog is reported like a failed open.
      set({ workspaceError: errorMessage(error) });
    }
  },

  async openFileInteractive() {
    const lang = get().settings.language;
    try {
      const path = await pickFile(nativeDialogTitle("打开文件", "Open File"));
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
      const picked = await pickWorkspaceFile(nativeDialogTitle("打开工作区文件", "Open Workspace File"));
      if (picked) await get().openWorkspaceSpecPath(picked);
    } catch (error) {
      set({ workspaceError: errorMessage(error) });
    }
  },

  async openWorkspaceSpecPath(path) {
    const lang = get().settings.language;
    try {
      const spec = await readWorkspaceSpec(path);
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
      const specPath = pathKey(spec.specPath ?? path);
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
        name: specDisplayName(specPath, spec.name),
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

  async openFolderAsWorkspaceInteractive() {
    let picked: string | null;
    try {
      picked = await pickFolder(nativeDialogTitle("打开文件夹并作为工作区", "Open Folder as Workspace"));
    } catch (error) {
      set({ workspaceError: errorMessage(error) });
      return;
    }
    if (!picked) return;
    const path = pathKey(picked);
    if (!path) return;
    const name = baseName(path);
    const folder = { path, name };
    set({
      workspaceCreate: {
        folders: [folder],
        name,
        savePath: defaultWorkspaceSavePath([folder], name),
      },
      workspaceError: null,
    });
  },

  closeWorkspaceCreate() {
    set({ workspaceCreate: null });
  },

  async finishWorkspaceCreate(folders, name, savePath) {
    const language = get().settings.language;
    try {
      await createWorkspaceSpec(savePath, folders, name.trim() || null);
      set({ workspaceCreate: null, workspaceError: null });
      await get().openWorkspaceSpecPath(savePath);
    } catch (error) {
      set({ workspaceError: errorMessage(error) });
      throw error;
    }
  },
  async addRootToWorkspace(workspaceId) {
    const language = get().settings.language;
    const workspace = get().workspaces.find((item) => item.id === workspaceId);
    if (!workspace || workspace.kind !== "workspace") return;
    try {
      const picked = await pickFolder(
        nativeDialogTitle("添加文件夹到工作区", "Add Folder to Workspace"),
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
      if (!before.specPath) throw new Error("Workspace has no descriptor file");
      const folders = [
        ...rootsOf(before).map((item) => ({ path: item.path, name: item.name })),
        { path: root.path, name: root.name },
      ];
      // The descriptor is authoritative: write it before mutating the UI so a
      // failed/read-only spec can never leave the two views disagreeing.
      await updateWorkspaceSpec(before.specPath, folders, null);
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
    const language = get().settings.language;
    if (roots.length <= 1) {
      set({
        workspaceManage: {
          kind: "error",
          workspaceId,
          count: roots.length,
          message: translate(language, "workspace.keepOneRoot"),
        },
      });
      return;
    }
    if (!workspace.specPath) {
      set({
        workspaceManage: {
          kind: "error",
          workspaceId,
          count: roots.length,
          message: translate(language, "workspace.noSpec"),
        },
      });
      return;
    }
    const remainingRoots = roots.filter((item) => item.id !== root.id);
    try {
      await updateWorkspaceSpec(
        workspace.specPath,
        remainingRoots.map((item) => ({ path: item.path, name: item.name })),
        null,
      );
    } catch (error) {
      set({
        workspaceManage: {
          kind: "error",
          workspaceId,
          count: roots.length,
          message: translate(language, "workspace.updateSpecFailed") + " " + errorMessage(error),
        },
      });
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
        compareSelection: pruneCompareSelection(current.compareSelection, [root.path]),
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
    schedulePersist(DRAFT_FLUSH_DELAY);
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
          name: specDisplayName(target.specPath, spec.name),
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
          compareSelection: pruneCompareSelection(
            current.compareSelection,
            stale.map((item) => item.path),
          ),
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
      schedulePersist(DRAFT_FLUSH_DELAY);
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
        compareSelection:
          state.compareSelection?.workspaceId === id ? null : state.compareSelection,
        welcomeOpen: workspaces.length === 0,
      };
    });
    schedulePersist(DRAFT_FLUSH_DELAY);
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
      // A selection never crosses workspaces: switching drops it.
      compareSelection:
        state.compareSelection && state.compareSelection.workspaceId !== id
          ? null
          : state.compareSelection,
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
      const column = options.line !== undefined ? options.column : sameTarget?.column;
      const shouldReveal =
        options.line !== undefined &&
        (options.line !== sameTarget?.line || options.column !== sameTarget?.column);
      set((s) => ({
        activeTabId: existing.id,
        tabs: s.tabs.map((tab) =>
          tab.id === existing.id
            ? {
                ...tab,
                // A tab opened through another workspace moves to the requested
                // one (e.g. a folder was absorbed into a multi-root group).
                workspaceId: workspace.id,
                target: {
                  kind: "file",
                  path,
                  relPath,
                  line: options.line ?? (tab.target.kind === "file" ? tab.target.line : undefined),
                  column,
                },
                revealToken: shouldReveal ? tab.revealToken + 1 : tab.revealToken,
                preview: tab.pinned ? false : (options.preview ?? tab.preview),
                external: options.external ?? tab.external,
              }
            : tab,
        ),
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: existing.id },
        welcomeOpen: false,
      }));
      schedulePersist();
      return;
    }

    const target: TabTarget = {
      kind: "file",
      path,
      relPath,
      line: options.line,
      column: options.line !== undefined ? options.column : undefined,
    };
    const preview = Boolean(options.preview);
    const built = buildTab(workspace.id, target, false, preview);
    const tab = options.external ? { ...built, external: true } : built;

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

  selectForCompare(file) {
    if (!file?.path) return;
    const state = get();
    if (state.compareSelection?.path === file.path) return;
    set({ compareSelection: { ...file } });
  },

  clearCompareSelection(workspaceId) {
    const current = get().compareSelection;
    if (!current) return;
    if (workspaceId && current.workspaceId !== workspaceId) return;
    set({ compareSelection: null });
  },

  openFileCompare(left, right, workspaceId) {
    if (!left?.path || !right?.path || left.path === right.path) return;
    const state = get();
    const preferred =
      workspaceId ?? state.compareSelection?.workspaceId ?? state.activeWorkspaceId;
    const leftOwner = resolvePathOwner(state.workspaces, left.path, preferred);
    const rightOwner = resolvePathOwner(state.workspaces, right.path, preferred);
    const workspace =
      leftOwner?.workspace ??
      rightOwner?.workspace ??
      (preferred ? state.workspaces.find((item) => item.id === preferred) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;

    // Normalise both sides against their own root so a multi-root comparison
    // keeps meaningful relative paths even across roots.
    const normalize = (ref: CompareFileRef, owner: PathOwner | null): CompareFileRef => ({
      path: ref.path,
      relPath:
        owner && owner.workspace.id === workspace.id
          ? owner.relPath
          : ref.relPath || relativePath(rootPathForFile(workspace, ref.path), ref.path),
      name: ref.name || baseName(ref.path),
    });
    const target: TabTarget = {
      kind: "file-diff",
      left: normalize(left, leftOwner),
      right: normalize(right, rightOwner),
      workspaceId: workspace.id,
    };
    const id = tabIdFor(target);
    const existing = state.tabs.find((tab) => tab.id === id);
    const nextTab = existing ?? buildTab(workspace.id, target, false, false);
    set((s) => ({
      tabs: existing ? s.tabs : [...s.tabs, nextTab],
      activeTabId: id,
      activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: id },
      // VS Code clears the pending selection once the comparison is open.
      compareSelection: null,
      welcomeOpen: false,
    }));
    schedulePersist();
  },

  async closeTab(id) {
    const closing = get().tabs.find((item) => item.id === id);
    if (closing && !(await confirmDiscardTabs([closing]))) return;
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
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  async closeOtherTabs(id) {
    const target = get().tabs.find((item) => item.id === id);
    if (!target) return;
    const closing = get().tabs.filter(
      (item) => item.workspaceId === target.workspaceId && item.id !== id && !item.pinned,
    );
    if (!(await confirmDiscardTabs(closing))) return;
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
        // The previously remembered tab may be among the closed ones.
        activeTabByWorkspace: { ...state.activeTabByWorkspace, [tab.workspaceId]: id },
        drafts: withoutDrafts(state.drafts, removed),
      };
    });
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  async closeAllTabs() {
    const state = get();
    const workspaceId = state.activeWorkspaceId;
    const closing = state.tabs.filter((tab) => tab.workspaceId === workspaceId && !tab.pinned);
    if (!(await confirmDiscardTabs(closing))) return;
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
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  setTabDirty(tabId, dirty) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || Boolean(tab.dirty) === dirty) return;
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId
          ? {
              ...item,
              dirty,
              // Editing a preview tab makes it permanent (VS Code behaviour); a
              // preview tab is never written to the crash-recovery payload.
              ...(dirty && item.preview ? { preview: false } : {}),
            }
          : item,
      ),
    }));
  },

  markTabSaved(tabId, mtime) {
    delete draftEditedAt[tabId];
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId
          ? { ...item, dirty: false, savedMtime: mtime, externalChange: false }
          : item,
      ),
      drafts: withoutDrafts(state.drafts, [tabId]),
    }));
    // The saved text must disappear from the recovery payload immediately.
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  setTabMtime(tabId, mtime) {
    if (!Number.isFinite(mtime)) return;
    const tab = get().tabs.find((item) => item.id === tabId);
    // A dirty tab is a restored draft: its recorded baseline mtime is what makes
    // the next save detect an external change, so the freshly read disk mtime
    // must not replace it.
    if (!tab || tab.dirty || tab.savedMtime === mtime) return;
    set((state) => ({
      tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, savedMtime: mtime } : item)),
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

  requestExpandAll() {
    set((state) => ({ ...state, expandAllToken: state.expandAllToken + 1 }));
  },

  consumeLineTarget(tabId) {
    set((state) => {
      let changed = false;
      const tabs = state.tabs.map((tab) => {
        if (tab.id !== tabId || tab.target.kind !== "file" || tab.target.line == null) return tab;
        changed = true;
        const { line: _line, column: _column, ...target } = tab.target;
        return { ...tab, target };
      });
      return changed ? { ...state, tabs } : state;
    });
    schedulePersist();
  },

  setTabDraft(tabId, text) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || !tab.dirty) return;
    if (get().drafts[tabId] === text) return;
    draftEditedAt[tabId] = Date.now();
    set((state) => ({ drafts: { ...state.drafts, [tabId]: text } }));
    // Debounced so a keystroke storm writes the state file at most ~2.5×/s.
    schedulePersist(DRAFT_PERSIST_DELAY);
  },

  clearTabDraft(tabId) {
    delete draftEditedAt[tabId];
    if (!(tabId in get().drafts)) return;
    set((state) => ({ drafts: withoutDrafts(state.drafts, [tabId]) }));
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  dismissDraftNotice() {
    if (get().draftNotice === null) return;
    set({ draftNotice: null });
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

  openInSplit(tabId) {
    const state = get();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    // Nothing is open in the primary pane yet: just activate the tab.
    if (!state.activeTabId) {
      get().activateTab(tabId);
      return;
    }
    // Both panes never show the same tab.
    if (tabId === state.activeTabId) return;
    // Only tabs of the visible workspace can occupy the visible split.
    if (tab.workspaceId !== state.activeWorkspaceId) return;
    if (state.secondaryTabId === tabId) {
      if (state.focusedPane !== "secondary") set({ focusedPane: "secondary" });
      return;
    }
    set({ secondaryTabId: tabId, focusedPane: "secondary" });
  },

  openActiveInSplit() {
    const state = get();
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (!active) return;
    if (state.secondaryTabId) {
      // A split already exists: swapping is the same intent. Focus follows the
      // active tab into the secondary pane.
      get().swapPanes();
      if (get().focusedPane !== "secondary") set({ focusedPane: "secondary" });
      return;
    }
    const siblings = state.tabs.filter((tab) => tab.workspaceId === active.workspaceId);
    if (siblings.length < 2) return;
    const index = siblings.findIndex((tab) => tab.id === active.id);
    // VS Code opens the left neighbour as the new primary; fall back to the right.
    const neighbour = siblings[index - 1] ?? siblings[index + 1];
    if (!neighbour) return;
    set({
      activeTabId: neighbour.id,
      secondaryTabId: active.id,
      focusedPane: "secondary",
      activeTabByWorkspace: {
        ...state.activeTabByWorkspace,
        [active.workspaceId]: neighbour.id,
      },
    });
    schedulePersist();
  },

  closeSplit() {
    if (!get().secondaryTabId) return;
    set({ secondaryTabId: null, focusedPane: "primary" });
  },

  swapPanes() {
    const state = get();
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    const secondary = splitTabOf(state);
    if (!active || !secondary) return;
    set({
      activeTabId: secondary.id,
      secondaryTabId: active.id,
      activeTabByWorkspace: {
        ...state.activeTabByWorkspace,
        [active.workspaceId]: secondary.id,
      },
    });
    schedulePersist();
  },

  setFocusedPane(pane) {
    if (pane === "secondary" && !splitTabOf(get())) return;
    if (get().focusedPane === pane) return;
    set({ focusedPane: pane });
  },

  setSplitRatio(ratio) {
    const next = clampSplitRatio(ratio);
    persistSplitRatio(next);
    if (get().splitRatio === next) return;
    set({ splitRatio: next });
  },

  requestSaveFocused() {
    const state = get();
    const id = focusedTabIdOf(state);
    if (id) state.requestSave(id);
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

  requestSearch(request) {
    get().setSidebarView("search");
    searchRequestSeq += 1;
    set({ searchRequest: { ...request, token: searchRequestSeq } });
  },

  consumeSearchRequest(token) {
    if (get().searchRequest?.token === token) set({ searchRequest: null });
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
    // A refresh follows every filesystem batch and usually reports what is
    // already shown: unchanged values keep their identity so the explorer, the
    // Changes pane and the app shell do not re-render. gitVersion still bumps.
    set((state) => {
      let rootGitInfo = state.rootGitInfo;
      let rootGitStatus = state.rootGitStatus;
      for (const entry of results) {
        const id = entry.root.id;
        const info = stableGitInfo(state.rootGitInfo[id], entry.info);
        if (info !== state.rootGitInfo[id]) {
          if (rootGitInfo === state.rootGitInfo) rootGitInfo = { ...state.rootGitInfo };
          rootGitInfo[id] = info;
        }
        const status = stableGitStatus(state.rootGitStatus[id], entry.status);
        if (status !== state.rootGitStatus[id]) {
          if (rootGitStatus === state.rootGitStatus) rootGitStatus = { ...state.rootGitStatus };
          rootGitStatus[id] = status;
        }
      }
      const workspaceInfo = stableGitInfo(state.gitInfo[targetId], primary?.info ?? null);
      const workspaceStatus = stableGitStatus(state.gitStatus[targetId], mergedStatus);
      let workspacesChanged = false;
      const workspaces = state.workspaces.map((item) => {
        if (item.id !== targetId) return item;
        const updatedRoots = rootsOf(item).map((root) => {
          const result = results.find((entry) => entry.root.id === root.id);
          if (!result) return root;
          const isGit = result.root.isGit;
          const gitBranch = result.info?.branch ?? root.gitBranch ?? null;
          const gitRoot = result.info?.root ?? root.gitRoot ?? null;
          if (root.isGit === isGit && root.gitBranch === gitBranch && root.gitRoot === gitRoot) return root;
          return { ...root, isGit, gitBranch, gitRoot };
        });
        const isGit = updatedRoots.some((root) => root.isGit);
        const gitBranch = updatedRoots[0]?.gitBranch ?? null;
        const gitRoot = updatedRoots[0]?.gitRoot ?? null;
        const stored = item.roots;
        const sameRoots =
          stored !== undefined &&
          stored.length === updatedRoots.length &&
          updatedRoots.every((root, index) => root === stored[index]);
        if (sameRoots && item.isGit === isGit && item.gitBranch === gitBranch && item.gitRoot === gitRoot) {
          return item;
        }
        workspacesChanged = true;
        return { ...item, roots: updatedRoots, isGit, gitBranch, gitRoot };
      });
      return {
        rootGitInfo,
        rootGitStatus,
        gitInfo:
          workspaceInfo === state.gitInfo[targetId] ? state.gitInfo : { ...state.gitInfo, [targetId]: workspaceInfo },
        gitStatus:
          workspaceStatus === state.gitStatus[targetId]
            ? state.gitStatus
            : { ...state.gitStatus, [targetId]: workspaceStatus },
        gitVersion: state.gitVersion + 1,
        workspaces: workspacesChanged ? workspaces : state.workspaces,
      };
    });
  },

  async stageGit(paths, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitStage(target.rootPath, paths);
    await get().refreshGit(target.workspace.id);
    bumpRefreshToken(set);
  },

  async unstageGit(paths, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitUnstage(target.rootPath, paths);
    await get().refreshGit(target.workspace.id);
    bumpRefreshToken(set);
  },

  async discardGit(paths, includeUntracked, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitDiscard(target.rootPath, paths, includeUntracked);
    await get().refreshGit(target.workspace.id);
    bumpRefreshToken(set);
  },

  async commitGit(message, options) {
    const target = gitWriteTarget(get(), options);
    if (!target) throw new Error("No workspace is open");
    const result = await api.gitCommit(target.rootPath, message);
    await get().refreshGit(target.workspace.id);
    bumpRefreshToken(set);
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

  copySelection(items) {
    if (items.length === 0) return;
    const language = get().settings.language;
    set({
      clipboard: { mode: "copy", items },
      fileOpNotice: { kind: "copied", name: clipboardLabel(language, items), path: items[0].path },
    });
  },

  cutSelection(items) {
    if (items.length === 0) return;
    const language = get().settings.language;
    set({
      clipboard: { mode: "cut", items },
      fileOpNotice: { kind: "cut", name: clipboardLabel(language, items), path: items[0].path },
    });
  },

  pasteClipboard(targetDir, options) {
    return pasteClipboardInto(get, set, targetDir, options);
  },

  duplicateSelection(item, options) {
    return duplicateClipboardItem(get, set, item, options);
  },

  clearClipboard() {
    if (get().clipboard === null) return;
    set({ clipboard: null });
  },

  refreshWorkspace() {
    set((state) => ({ refreshToken: state.refreshToken + 1 }));
    void get().refreshGit();
  },

  setExpanded(workspaceId, paths) {
    const current = get().expanded[workspaceId];
    if (current && current.length === paths.length && current.every((path, index) => path === paths[index])) return;
    set((state) => ({ expanded: { ...state.expanded, [workspaceId]: paths } }));
    schedulePersist();
  },

  setReading(key, value) {
    // Viewers report their position again on unmount; an unchanged value is
    // neither a state change nor a reason to rewrite the state file.
    if (get().reading[key] === value) return;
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
    // The watcher emits the single marker ".git" for index/HEAD/refs changes.
    // Keep that revision separate from ordinary file churn so open diffs do not
    // reload for every build-output write.
    const gitMetadataChanged = changed.has(".git");
    const changedList = Array.from(changed).slice(0, WATCH_PATH_CAP);
    const now = Date.now();

    set((previous) => {
      let reloaded = false;
      const tabs = previous.tabs.map((tab) => {
        if (!affectedIds.has(tab.workspaceId)) return tab;
        if (tab.target.kind === "file-diff") {
          const workspace = previous.workspaces.find((item) => item.id === tab.workspaceId);
          if (!workspace) return tab;
          const touches = (ref: CompareFileRef): boolean => {
            const rootPath = rootPathForFile(workspace, ref.path);
            if (pathKey(rootPath) !== rootKey) return false;
            return (
              changed.has(normalizeSlashes(relativePath(rootPath, ref.path))) ||
              changed.has(normalizeSlashes(ref.path))
            );
          };
          if (!touches(tab.target.left) && !touches(tab.target.right)) return tab;
          if (!autoRefresh) return tab;
          // No dirty concept for a comparison: always safe to re-read both sides.
          reloaded = true;
          return { ...tab, reloadToken: (tab.reloadToken ?? 0) + 1 };
        }
        if (tab.target.kind !== "file") return tab;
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
        reloaded = true;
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
        // Most batches touch no open tab: keeping the array spares every tab
        // consumer (the app shell included) a render per batch.
        tabs: tabs.some((tab, index) => tab !== previous.tabs[index]) ? tabs : previous.tabs,
        fsRevision,
        fsChangedAt,
        fsChangedPaths,
        gitMetadataVersion:
          previous.gitMetadataVersion + (gitMetadataChanged ? 1 : 0),
        // A dirty tab is a conflict, not a silent reload: skip the "updated" toast.
        fsNotice: reloaded ? now : previous.fsNotice,
      };
    });
    // A full batch may have dropped other open files: compare them with the disk.
    if (changed.size >= WATCH_PATH_CAP) scheduleCappedRecheck(get, set, rootKey);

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
    // Forced writes too: quitting during a slow boot (or after a failed
    // state_load, see init) must keep the saved session.
    if (!sessionLoaded) return;
    persistPending = false;
    const state = get();
    // Unsaved drafts ride in the session blob: the native state.json keeps the
    // session as opaque JSON, so no Rust schema change is needed and the browser
    // mock persists them in localStorage for free.
    const drafts = state.hydrated ? collectPersistedDrafts(state) : null;
    const persistedTabs = state.tabs.filter((tab) => !tab.external);
    const persistedIds = new Set(persistedTabs.map((tab) => tab.id));
    const persistedActiveTabs = Object.fromEntries(
      Object.entries(state.activeTabByWorkspace).filter(([, tabId]) => persistedIds.has(tabId)),
    );
    const session: PersistedSession = {
      activeWorkspaceId: state.activeWorkspaceId,
      tabs: persistedTabs.map((tab) => ({
        workspaceId: tab.workspaceId,
        target: tab.target,
        pinned: tab.pinned,
      })),
      activeTabByWorkspace: persistedActiveTabs,
      expanded: state.expanded,
      reading: state.reading,
      sidebarView: state.sidebarView,
      sidebarOpen: state.sidebarOpen,
      outlineOpen: state.outlineOpen,
      terminalOpen: state.terminalOpen,
      // Always present: an empty array is what erases a draft after save/close.
      drafts: drafts?.drafts ?? [],
    };
    if (drafts && drafts.skippedSize > 0) {
      publishDraftNotice({ kind: "size", count: drafts.skippedSize, limit: DRAFT_MAX_BYTES });
    } else if (drafts && drafts.skippedTotal > 0) {
      publishDraftNotice({ kind: "total", count: drafts.skippedTotal, limit: DRAFT_TOTAL_MAX_BYTES });
    }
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

/**
 * Keep the split invariant after *every* mutation instead of re-deriving it in
 * each action: closing a tab, deleting a file, closing a workspace, switching
 * workspaces and activating the secondary tab all funnel through here. The
 * extra notification is a no-op when the state is already valid.
 */
useAppStore.subscribe((state, previous) => {
  const patch = normalizeSplitPatch(state);
  if (patch) {
    useAppStore.setState(patch);
    return;
  }
  // Opening / activating a tab targets the primary pane, so focus follows it
  // there. Both-pane changes (swap, open-to-side) keep their explicit focus.
  if (
    state.focusedPane === "secondary" &&
    state.activeTabId !== previous.activeTabId &&
    state.secondaryTabId === previous.secondaryTabId
  ) {
    useAppStore.setState({ focusedPane: "primary" });
  }
});
