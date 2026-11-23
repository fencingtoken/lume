import { create } from "zustand";
import type {
  AppSettings,
  FsChangeEvent,
  GitInfo,
  GitStatusEntry,
  PersistedSession,
  PersistedState,
  SidebarView,
  Tab,
  TabTarget,
  Workspace,
} from "@/types";
import { api } from "@/lib/ipc";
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
  gitInfo: Record<string, GitInfo | null>;
  gitStatus: Record<string, GitStatusEntry[]>;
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

  init: () => Promise<void>;
  addWorkspace: (path: string) => Promise<Workspace | null>;
  addWorkspaceInteractive: () => Promise<void>;
  removeWorkspace: (id: string) => void;
  selectWorkspace: (id: string) => void;
  openFile: (path: string, options?: OpenFileOptions) => void;
  openDiff: (path: string, status: GitStatusEntry["status"], commitId?: string) => void;
  openCommit: (commitId: string) => void;
  closeTab: (id: string) => void;
  closeOtherTabs: (id: string) => void;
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
  refreshWorkspace: () => void;
  setExpanded: (workspaceId: string, paths: string[]) => void;
  setReading: (key: string, value: number) => void;
  getActiveWorkspace: () => Workspace | null;
  setWorkspaceError: (message: string | null) => void;
  applyFsChange: (event: FsChangeEvent) => void;
  dismissFsNotice: () => void;
  persistNow: (force?: boolean) => Promise<void>;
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
    docWidth: settings.docWidth === "wide" ? "wide" : "narrow",
    materialOpacity:
      typeof settings.materialOpacity === "number" && Number.isFinite(settings.materialOpacity)
        ? Math.min(1, Math.max(0.45, settings.materialOpacity))
        : DEFAULT_SETTINGS.materialOpacity,
    sidebarWidth: clamp(settings.sidebarWidth, 220, 460, DEFAULT_SETTINGS.sidebarWidth),
    outlineWidth: clamp(settings.outlineWidth, 180, 360, DEFAULT_SETTINGS.outlineWidth),
    ignorePatterns: Array.isArray(settings.ignorePatterns)
      ? settings.ignorePatterns.filter((pattern): pattern is string => typeof pattern === "string")
      : DEFAULT_SETTINGS.ignorePatterns,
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
  if (target.kind === "commit") return "commit:" + target.commitId;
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

function workspaceForFilePath(workspaces: Workspace[], path: string): Workspace | null {
  let best: Workspace | null = null;
  for (const workspace of workspaces) {
    if (path === workspace.path || path.startsWith(workspace.path + "/")) {
      if (!best || workspace.path.length > best.path.length) best = workspace;
    }
  }
  return best;
}

function findReadme(paths: string[]): string | null {
  const candidates = ["README.md", "readme.md", "Readme.md", "README.markdown", "docs/README.md", "docs/readme.md"];
  for (const candidate of candidates) {
    if (paths.includes(candidate)) return candidate;
  }
  return null;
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
  gitInfo: {},
  gitStatus: {},
  gitVersion: 0,
  refreshToken: 0,
  searchFocusToken: 0,
  fsRevision: {},
  fsChangedAt: {},
  fsChangedPaths: {},
  fsNotice: null,

  async init() {
    try {
      const persisted = await api.stateLoad();
      const settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(persisted.settings ?? {}) });
      const rawWorkspaces = Array.isArray(persisted.workspaces) ? persisted.workspaces : [];

      const validated = await Promise.all(
        rawWorkspaces.map(async (workspace) => {
          const base = {
            ...workspace,
            ignore: Array.isArray(workspace.ignore) ? workspace.ignore : [],
            addedAt: workspace.addedAt ?? Date.now(),
            lastOpenedAt: workspace.lastOpenedAt ?? Date.now(),
          };
          try {
            const info = await api.workspaceOpen(workspace.path);
            return { ...base, ...info, available: true } as Workspace;
          } catch {
            // Keep the entry so an unmounted drive does not silently erase the workspace.
            return {
              ...base,
              isGit: false,
              gitBranch: null,
              gitRoot: null,
              available: false,
            } as Workspace;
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
        get().selectWorkspace(existing.id);
        return existing;
      }
      const workspace: Workspace = {
        ...info,
        addedAt: Date.now(),
        lastOpenedAt: Date.now(),
        ignore: [],
      };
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
    const path = await pickFolder();
    if (path) await get().addWorkspace(path);
  },

  removeWorkspace(id) {
    void api.workspaceClose(id).catch(() => undefined);
    set((state) => {
      const workspaces = state.workspaces.filter((workspace) => workspace.id !== id);
      const tabs = state.tabs.filter((tab) => tab.workspaceId !== id);
      const activeTabByWorkspace = { ...state.activeTabByWorkspace };
      delete activeTabByWorkspace[id];
      let activeWorkspaceId = state.activeWorkspaceId;
      if (activeWorkspaceId === id) activeWorkspaceId = workspaces[0]?.id ?? null;
      let activeTabId = state.activeTabId;
      if (!tabs.some((tab) => tab.id === activeTabId)) {
        activeTabId = activeWorkspaceId ? (activeTabByWorkspace[activeWorkspaceId] ?? tabs.find((tab) => tab.workspaceId === activeWorkspaceId)?.id ?? null) : null;
      }
      return {
        workspaces,
        tabs,
        activeWorkspaceId,
        activeTabId,
        activeTabByWorkspace,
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
    const workspace =
      (options.workspaceId ? state.workspaces.find((item) => item.id === options.workspaceId) : null) ??
      workspaceForFilePath(state.workspaces, path) ??
      state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;

    const relPath = relativePath(workspace.path, path);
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

  openDiff(path, status, commitId) {
    const state = get();
    const workspace = workspaceForFilePath(state.workspaces, path) ?? state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;
    const relPath = relativePath(workspace.path, path);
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

  openCommit(commitId) {
    const state = get();
    const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
    if (!workspace) return;
    const target: TabTarget = { kind: "commit", commitId };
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
      return { ...state, tabs: remaining, activeTabId, activeTabByWorkspace };
    });
    schedulePersist();
  },

  closeOtherTabs(id) {
    set((state) => {
      const tab = state.tabs.find((item) => item.id === id);
      if (!tab) return state;
      return {
        tabs: state.tabs.filter((item) => item.workspaceId !== tab.workspaceId || item.id === id || item.pinned),
        activeTabId: id,
      };
    });
    schedulePersist();
  },

  closeAllTabs() {
    set((state) => {
      const workspaceId = state.activeWorkspaceId;
      const tabs = state.tabs.filter(
        (tab) => tab.workspaceId !== workspaceId || tab.pinned,
      );
      const activeTabByWorkspace = { ...state.activeTabByWorkspace };
      const remaining = tabs.filter((tab) => tab.workspaceId === workspaceId);
      let activeTabId: string | null = state.activeTabId;
      if (workspaceId) {
        if (remaining.length > 0) {
          activeTabId = remaining[0].id;
          activeTabByWorkspace[workspaceId] = remaining[0].id;
        } else {
          activeTabId = null;
          delete activeTabByWorkspace[workspaceId];
        }
      }
      return { tabs, activeTabId, activeTabByWorkspace };
    });
    schedulePersist();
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
    if (!workspace || !workspace.isGit) {
      set((state) => ({
        gitInfo: { ...state.gitInfo, [targetId]: null },
        gitStatus: { ...state.gitStatus, [targetId]: [] },
      }));
      return;
    }
    const ignore = [...get().settings.ignorePatterns, ...workspace.ignore];
    const requestId = (gitRequests[targetId] ?? 0) + 1;
    gitRequests[targetId] = requestId;
    try {
      const [info, status] = await Promise.all([
        api.gitInfo(workspace.path),
        api.gitStatus(workspace.path, ignore),
      ]);
      if (gitRequests[targetId] !== requestId) return;
      set((state) => ({
        gitInfo: { ...state.gitInfo, [targetId]: info },
        gitStatus: { ...state.gitStatus, [targetId]: status },
        gitVersion: state.gitVersion + 1,
        workspaces: info?.branch
          ? state.workspaces.map((item) => (item.id === targetId ? { ...item, gitBranch: info.branch } : item))
          : state.workspaces,
      }));
    } catch {
      if (gitRequests[targetId] !== requestId) return;
      set((state) => ({
        gitInfo: { ...state.gitInfo, [targetId]: state.gitInfo[targetId] ?? null },
        gitStatus: { ...state.gitStatus, [targetId]: [] },
      }));
    }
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
    const workspace =
      state.workspaces.find(
        (item) => item.path === event.workspace || item.id === event.workspace,
      ) ?? null;
    if (!workspace) return;

    const changed = new Set(
      (Array.isArray(event.paths) ? event.paths : [])
        .filter((path): path is string => typeof path === "string" && path.length > 0)
        .map((path) => normalizeSlashes(path)),
    );
    if (changed.size === 0) return;

    const autoRefresh = state.settings.autoRefresh;
    const changedList = Array.from(changed).slice(0, 200);

    set((previous) => {
      const tabs = autoRefresh
        ? previous.tabs.map((tab) => {
            if (tab.workspaceId !== workspace.id || tab.target.kind !== "file") return tab;
            const relPath = normalizeSlashes(relativePath(workspace.path, tab.target.path));
            if (!changed.has(relPath) && !changed.has(normalizeSlashes(tab.target.path))) return tab;
            return { ...tab, reloadToken: (tab.reloadToken ?? 0) + 1 };
          })
        : previous.tabs;
      return {
        tabs,
        fsRevision: {
          ...previous.fsRevision,
          [workspace.id]: (previous.fsRevision[workspace.id] ?? 0) + 1,
        },
        fsChangedAt: { ...previous.fsChangedAt, [workspace.id]: Date.now() },
        fsChangedPaths: { ...previous.fsChangedPaths, [workspace.id]: changedList },
        fsNotice: autoRefresh ? Date.now() : previous.fsNotice,
      };
    });

    // The tree revision is enough for files; git needs a fresh status pass.
    if (workspace.isGit) void get().refreshGit(workspace.id);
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
