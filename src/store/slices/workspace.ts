import type { StateCreator } from "zustand";
import type { Workspace, WorkspaceNotice } from "@/types";
import { api, pickFile, pickFolder, pickWorkspaceFile } from "@/lib/ipc";
import { nativeDialogTitle } from "@/lib/platform";
import { dirName } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { DRAFT_FLUSH_DELAY, schedulePersist, withoutDrafts } from "@/store/persistence";
import { confirmDiscardTabs } from "@/store/tabHelpers";
import {
  errorMessage,
  expandedStateKey,
  findReadme,
  isStandaloneWorkspace,
  makeFolderWorkspace,
  pathKey,
  rootFromInfo,
  rootsOf,
  standaloneWorkspace,
} from "@/store/workspaceRoots";

export interface WorkspaceSlice {
  workspaceError: string | null;
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  /** Translated-by-the-shell notice for multi-folder / workspace-file opens. */
  notice: WorkspaceNotice | null;
  addWorkspace: (path: string) => Promise<Workspace | null>;
  addWorkspaceInteractive: () => Promise<void>;
  /** ⌘⇧O: system file picker → standalone workspace + tab (no tree/readme/git). */
  openFileInteractive: () => Promise<void>;
  /** Open a known file path as (or reuse) a standalone file workspace. */
  openStandaloneFile: (path: string) => Promise<void>;
  /** ⌘⌥O: parse a .code-workspace file and open ONE multi-root workspace group. */
  openWorkspaceFileInteractive: () => Promise<void>;
  dismissNotice: () => void;
  /** Close a workspace: its dirty tabs are confirmed first, like closing a tab. */
  removeWorkspace: (id: string) => Promise<void>;
  selectWorkspace: (id: string) => void;
  getActiveWorkspace: () => Workspace | null;
  setWorkspaceError: (message: string | null) => void;
}

export const createWorkspaceSlice: StateCreator<AppState, [], [], WorkspaceSlice> = (set, get) => ({
  workspaceError: null,
  workspaces: [],
  activeWorkspaceId: null,
  notice: null,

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
        welcomeOpen: false,
        workspaceError: null,
      }));
      // selectWorkspace sets the active workspace together with its active
      // tab. Presetting activeWorkspaceId here made it early-return and left
      // activeTabId pointing at the previous workspace's tab.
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

  dismissNotice() {
    if (get().notice === null) return;
    set({ notice: null });
  },

  async removeWorkspace(id) {
    // Removing a workspace closes all of its tabs and drops their drafts,
    // so ask before touching anything when one of them has unsaved edits.
    const closingTabs = get().tabs.filter((tab) => tab.workspaceId === id);
    if (!(await confirmDiscardTabs(closingTabs))) return;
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
        void api.goXrefClose(path).catch(() => undefined);
        void api.tsRelease(path).catch(() => undefined);
        void api.javaRelease(path).catch(() => undefined);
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
        welcomeOpen: workspaces.length === 0 || state.welcomeOpen,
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

  getActiveWorkspace() {
    const state = get();
    return state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId) ?? null;
  },

  setWorkspaceError(message) {
    set({ workspaceError: message });
  },
});
