import type { StateCreator, StoreApi } from "zustand";
import type { CompareFileRef, CompareFileSelection, GitStatusEntry, Tab, TabTarget } from "@/types";
import { baseName, relativePath } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { DRAFT_FLUSH_DELAY, schedulePersist, withoutDrafts } from "@/store/persistence";
import { buildTab, confirmDiscardTabs, tabIdFor } from "@/store/tabHelpers";
import type { OpenFileOptions } from "@/store/types";
import { type PathOwner, resolvePathOwner, rootPathForFile } from "@/store/workspaceRoots";
import { api } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { type RangeInput, rangeTarget } from "@/lib/gitRange";
import { translate } from "@/i18n";
import {
  type ClosedTab,
  closedTabOf,
  nextActiveAfterClose,
  popClosed,
  pruneMru,
  pushClosed,
  relativeTabId,
  touchMru,
} from "@/store/tabHistory";

export interface TabsSlice {
  tabs: Tab[];
  activeTabId: string | null;
  activeTabByWorkspace: Record<string, string>;
  /**
   * The file picked with "Select for Compare". VS Code semantics: at most one
   * per workspace, cleared on workspace switch/close and before opening a
   * comparison. Never persisted across launches.
   */
  compareSelection: CompareFileSelection | null;
  openFile: (path: string, options?: OpenFileOptions) => void;
  openDiff: (path: string, status: GitStatusEntry["status"], commitId?: string, workspaceId?: string) => void;
  openCommit: (commitId: string, options?: { workspaceId?: string; rootPath?: string }) => void;
  /**
   * Open (or focus and re-target) a read-only tab of a file as it was in one
   * commit. An existing tab of the same revision only moves to the line.
   */
  openFileRevision: (
    target: Omit<Extract<TabTarget, { kind: "file-rev" }>, "kind">,
    workspaceId?: string,
  ) => void;
  /** Mark one file as the left side of the next comparison. */
  selectForCompare: (file: CompareFileSelection) => void;
  /** Drop the pending selection (optionally only when it belongs to a workspace). */
  clearCompareSelection: (workspaceId?: string) => void;
  /** Open (or focus) a read-only two-file comparison tab. */
  openFileCompare: (left: CompareFileRef, right: CompareFileRef, workspaceId?: string) => void;
  /**
   * Open (or focus) a branch / commit range comparison of one git root:
   * "what head changed relative to base". head may be GIT_WORKTREE_REV.
   */
  openRangeCompare: (input: RangeInput & { workspaceId?: string }) => void;
  openWorktreeStory: (rootPath: string, workspaceId?: string) => void;
  closeTab: (id: string) => Promise<void>;
  closeOtherTabs: (id: string) => Promise<void>;
  /** Close every tab right of `id` in its workspace's tab order (VS Code). */
  closeTabsToRight: (id: string) => Promise<void>;
  closeAllTabs: () => Promise<void>;
  activateTab: (id: string) => void;
  /** Turn a preview (italic) tab into a kept one; kept tabs are unchanged. */
  keepTab: (id: string) => void;
  reorderTab: (id: string, toIndex: number) => void;
  /**
   * Tab ids, most recently focused first (all workspaces). Drives ⌃Tab, the
   * quick-open "recent" list and the tab that gets focus after a close.
   * Runtime only.
   */
  tabMru: string[];
  /** Closed tabs ⇧⌘T can reopen, newest last. Runtime only. */
  closedTabs: ClosedTab[];
  /** ⇧⌘T: reopen the newest closed tab of the active workspace. */
  reopenClosedTab: () => Promise<void>;
  /** ⇧⌘[ / ⇧⌘]: activate the left (-1) or right (+1) neighbour, wrapping. */
  activateRelativeTab: (delta: number) => void;
}

/** Closed-tab entries for `closing`, with their positions in the workspace. */
function closedEntries(tabs: Tab[], closing: Tab[]): ClosedTab[] {
  return closing.map((tab) => {
    const workspaceTabs = tabs.filter((item) => item.workspaceId === tab.workspaceId);
    return closedTabOf(tab, Math.max(0, workspaceTabs.findIndex((item) => item.id === tab.id)));
  });
}

/**
 * Most-recently-used order follows the focused tab (either split pane),
 * whatever action moved it, and forgets tabs that closed.
 */
function trackTabMru(store: StoreApi<AppState>): void {
  store.subscribe((state, previous) => {
    const focused =
      state.focusedPane === "secondary" && state.secondaryTabId ? state.secondaryTabId : state.activeTabId;
    let mru = state.tabMru;
    if (state.tabs !== previous.tabs) mru = pruneMru(mru, new Set(state.tabs.map((tab) => tab.id)));
    if (focused && state.tabs.some((tab) => tab.id === focused)) mru = touchMru(mru, focused);
    if (mru !== state.tabMru) store.setState({ tabMru: mru });
  });
}

export const createTabsSlice: StateCreator<AppState, [], [], TabsSlice> = (set, get, store) => (trackTabMru(store), {
  tabs: [],
  activeTabId: null,
  activeTabByWorkspace: {},
  compareSelection: null,
  tabMru: [],
  closedTabs: [],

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
    // roots of one group keep distinct, meaningful tab subtitles. An outside
    // file has no root: its absolute path doubles as the label path.
    const relPath = options.outside
      ? path
      : owner && owner.workspace.id === workspace.id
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
                // A kept tab never falls back to preview; a preview tab is kept
                // once something opens it without the preview flag.
                preview: tab.preview && options.preview !== false,
                external: options.external ?? tab.external,
                outside: options.outside ?? tab.outside,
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
    const built = buildTab(workspace.id, target, preview);
    const tab = options.outside
      ? { ...built, external: true, outside: true }
      : options.external
        ? { ...built, external: true }
        : built;
    // A live "open at line" request must win over any view state saved for
    // this path (quick open "name:12", search hits, definitions). Session
    // restored tabs keep revealToken 0 and therefore restore their saved view.
    if (options.line !== undefined) tab.revealToken = 1;

    set((s) => {
      let tabs = [...s.tabs];
      if (preview) {
        const existingPreview = tabs.find((item) => item.workspaceId === workspace.id && item.preview);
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
    const tab = buildTab(workspace.id, target, false);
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
    const tab = buildTab(workspace.id, target, false);
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: tab.id },
      welcomeOpen: false,
    }));
    schedulePersist();
  },

  openFileRevision(input, workspaceId) {
    const state = get();
    const workspace =
      (workspaceId ? state.workspaces.find((item) => item.id === workspaceId) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace || !input.rev || !input.relPath) return;
    const target: TabTarget = { kind: "file-rev", ...input };
    const id = tabIdFor(target);
    const existing = state.tabs.find((tab) => tab.id === id);
    if (existing) {
      set((s) => ({
        activeTabId: id,
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: id },
        tabs: s.tabs.map((tab) => {
          if (tab.id !== id || tab.target.kind !== "file-rev") return tab;
          const merged: TabTarget = {
            ...target,
            time: input.time ?? tab.target.time,
            line: input.line ?? tab.target.line,
          };
          return { ...tab, target: merged, revealToken: input.line !== undefined ? tab.revealToken + 1 : tab.revealToken };
        }),
      }));
      return;
    }
    const tab = buildTab(workspace.id, target, false);
    if (input.line !== undefined) tab.revealToken = 1;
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

  openWorktreeStory(rootPath, workspaceId) {
    const state = get();
    const workspace =
      (workspaceId ? state.workspaces.find((item) => item.id === workspaceId) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace || !rootPath) return;
    const target: TabTarget = { kind: "git-story", rootPath };
    const id = tabIdFor(target);
    if (state.tabs.some((tab) => tab.id === id)) {
      set((s) => ({
        activeTabId: id,
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: id },
        welcomeOpen: false,
      }));
      return;
    }
    const tab = buildTab(workspace.id, target, false);
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: tab.id },
      welcomeOpen: false,
    }));
    schedulePersist();
  },

  openRangeCompare(input) {
    const state = get();
    const workspace =
      (input.workspaceId ? state.workspaces.find((item) => item.id === input.workspaceId) : null) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace || !input.rootPath || !input.base || !input.head || input.base === input.head) return;
    const target = rangeTarget(input, translate(state.settings.language, "git.range.worktree"));
    const id = tabIdFor(target);
    if (state.tabs.some((tab) => tab.id === id)) {
      set((s) => ({
        activeTabId: id,
        activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: id },
        welcomeOpen: false,
      }));
      return;
    }
    const tab = buildTab(workspace.id, target, false);
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
      activeTabByWorkspace: { ...s.activeTabByWorkspace, [workspace.id]: tab.id },
      welcomeOpen: false,
    }));
    schedulePersist();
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
    const nextTab = existing ?? buildTab(workspace.id, target, false);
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
      const remaining = state.tabs.filter((item) => item.id !== id);
      let activeTabId = state.activeTabId;
      if (activeTabId === id) {
        // VS Code: focus goes to the most recently used tab, not the neighbour.
        activeTabId = nextActiveAfterClose(workspaceTabs, new Set([id]), state.tabMru, state.secondaryTabId);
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
        closedTabs: pushClosed(state.closedTabs, closedEntries(state.tabs, [tab])),
      };
    });
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  async closeOtherTabs(id) {
    const target = get().tabs.find((item) => item.id === id);
    if (!target) return;
    const closing = get().tabs.filter(
      (item) => item.workspaceId === target.workspaceId && item.id !== id,
    );
    if (!(await confirmDiscardTabs(closing))) return;
    set((state) => {
      const tab = state.tabs.find((item) => item.id === id);
      if (!tab) return state;
      const tabs = state.tabs.filter(
        (item) => item.workspaceId !== tab.workspaceId || item.id === id,
      );
      const kept = new Set(tabs.map((item) => item.id));
      const removed: string[] = [];
      for (const item of state.tabs) if (!kept.has(item.id)) removed.push(item.id);
      const closedTabs = state.tabs.filter((item) => !kept.has(item.id));
      return {
        tabs,
        activeTabId: id,
        closedTabs: pushClosed(state.closedTabs, closedEntries(state.tabs, closedTabs)),
        // The previously remembered tab may be among the closed ones.
        activeTabByWorkspace: { ...state.activeTabByWorkspace, [tab.workspaceId]: id },
        drafts: withoutDrafts(state.drafts, removed),
      };
    });
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  async closeTabsToRight(id) {
    const state = get();
    const target = state.tabs.find((item) => item.id === id);
    if (!target) return;
    const workspaceTabs = state.tabs.filter((item) => item.workspaceId === target.workspaceId);
    const closing = workspaceTabs.slice(workspaceTabs.findIndex((item) => item.id === id) + 1);
    if (closing.length === 0) return;
    if (!(await confirmDiscardTabs(closing))) return;
    const removedIds = new Set(closing.map((item) => item.id));
    set((previous) => {
      const closedTabs = previous.tabs.filter((item) => removedIds.has(item.id));
      // The anchor tab may have closed while the confirmation was open.
      if (closedTabs.length === 0 || !previous.tabs.some((item) => item.id === id)) return previous;
      const tabs = previous.tabs.filter((item) => !removedIds.has(item.id));
      // The tab the menu was opened on stays; it takes focus only when the
      // active tab was among the closed ones (VS Code keeps a surviving one).
      const keepActive = previous.activeTabId !== null && !removedIds.has(previous.activeTabId);
      const activeTabId = keepActive ? previous.activeTabId : id;
      return {
        tabs,
        activeTabId,
        activeTabByWorkspace: keepActive
          ? previous.activeTabByWorkspace
          : { ...previous.activeTabByWorkspace, [target.workspaceId]: id },
        drafts: withoutDrafts(previous.drafts, Array.from(removedIds)),
        closedTabs: pushClosed(previous.closedTabs, closedEntries(previous.tabs, closedTabs)),
      };
    });
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  async closeAllTabs() {
    const state = get();
    const workspaceId = state.activeWorkspaceId;
    const closing = state.tabs.filter((tab) => tab.workspaceId === workspaceId);
    if (!(await confirmDiscardTabs(closing))) return;
    set((previous) => {
      const tabs = previous.tabs.filter(
        (tab) => tab.workspaceId !== workspaceId,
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
      const closedTabs = previous.tabs.filter((tab) => !kept.has(tab.id));
      return {
        tabs,
        activeTabId,
        activeTabByWorkspace,
        drafts: withoutDrafts(previous.drafts, removed),
        closedTabs: pushClosed(previous.closedTabs, closedEntries(previous.tabs, closedTabs)),
      };
    });
    schedulePersist(DRAFT_FLUSH_DELAY);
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

  keepTab(id) {
    if (!get().tabs.some((tab) => tab.id === id && tab.preview)) return;
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, preview: false } : tab)),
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

  async reopenClosedTab() {
    const workspaceId = get().activeWorkspaceId;
    if (!workspaceId) return;
    const { entry, stack } = popClosed(get().closedTabs, workspaceId, (item) =>
      get().tabs.some((tab) => tab.id === tabIdFor(item.target)),
    );
    set({ closedTabs: stack });
    if (!entry || !get().workspaces.some((workspace) => workspace.id === entry.workspaceId)) return;
    const path = entry.target.kind === "file" ? entry.target.path : null;
    // Closing dropped the read grant of outside and dependency files.
    if (path && isTauri) {
      try {
        if (entry.outside) await api.grantReadDir(path);
        else if (entry.external) await api.grantRead(path);
      } catch {
        // The viewer shows "file not found" if the grant failed.
      }
    }
    const built = buildTab(entry.workspaceId, entry.target, false);
    const tab: Tab = {
      ...built,
      ...(entry.external ? { external: true } : {}),
      ...(entry.outside ? { outside: true } : {}),
    };
    set((state) => {
      // A concurrent open of the same target wins; just focus it.
      if (state.tabs.some((item) => item.id === tab.id)) {
        return {
          activeTabId: tab.id,
          activeTabByWorkspace: { ...state.activeTabByWorkspace, [entry.workspaceId]: tab.id },
        };
      }
      const workspaceTabs = state.tabs.filter((item) => item.workspaceId === entry.workspaceId);
      const others = state.tabs.filter((item) => item.workspaceId !== entry.workspaceId);
      const reordered = [...workspaceTabs];
      reordered.splice(Math.min(entry.index, reordered.length), 0, tab);
      return {
        tabs: [...reordered, ...others],
        activeTabId: tab.id,
        activeTabByWorkspace: { ...state.activeTabByWorkspace, [entry.workspaceId]: tab.id },
        welcomeOpen: false,
      };
    });
    schedulePersist();
  },

  activateRelativeTab(delta) {
    const state = get();
    const tabs = state.tabs.filter((tab) => tab.workspaceId === state.activeWorkspaceId);
    const next = relativeTabId(tabs, state.activeTabId, delta);
    if (next && next !== state.activeTabId) get().activateTab(next);
  },
});
