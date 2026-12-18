import type { StateCreator } from "zustand";
import type { Workspace, WorkspaceManageNotice, WorkspaceRoot } from "@/types";
import {
  api,
  createWorkspaceSpec,
  pickFolder,
  readWorkspaceSpec,
  updateWorkspaceSpec,
} from "@/lib/ipc";
import { translate } from "@/i18n";
import { nativeDialogTitle } from "@/lib/platform";
import { baseName } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { DRAFT_FLUSH_DELAY, schedulePersist, withoutDrafts } from "@/store/persistence";
import { confirmDiscardTabs, pruneCompareSelection } from "@/store/tabHelpers";
import type { WorkspaceCreateDraft, WorkspaceCreateFolder } from "@/store/types";
import {
  bumpWorkspaceRevision,
  errorMessage,
  expandedStateKey,
  pathKey,
  rootFromInfo,
  rootsOf,
} from "@/store/workspaceRoots";
import { recheckWorkspace as recheckRoots } from "@/store/workspaceRecheck";
import {
  closeTabsUnderRoots,
  defaultWorkspaceSavePath,
  releaseWorkspaceScopes,
  specDisplayName,
  specFolders,
  withRoots,
} from "@/store/workspaceScopes";

export interface WorkspaceGroupSlice {
  /** Feedback for add-root / remove-root / reload-spec actions of a group. */
  workspaceManage: WorkspaceManageNotice | null;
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
  /**
   * "Check again" for an unavailable folder, file or root: re-register every
   * root and mark each by the answer. Restored roots get their watcher (derived
   * from the workspace list), tree and git status back. Null when the workspace
   * is gone.
   */
  recheckWorkspace: (workspaceId: string) => Promise<{ restored: number; failed: number } | null>;
  dismissWorkspaceManage: () => void;
}

export const createWorkspaceGroupSlice: StateCreator<AppState, [], [], WorkspaceGroupSlice> = (set, get) => ({
  workspaceCreate: null,
  workspaceManage: null,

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
    // Removing a root closes the tabs that live under it. Ask about dirty
    // ones before writing the spec, so declining leaves file and state as-is.
    const closing = closeTabsUnderRoots(state, workspaceId, [root.path]);
    const closingTabs = state.tabs.filter((tab) => closing.closedIds.has(tab.id));
    if (!(await confirmDiscardTabs(closingTabs))) return;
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
        // Reloading closes the tabs of folders dropped from the spec. Ask
        // before releasing scopes or mutating state when one is dirty.
        const stalePaths = stale.map((root) => root.path);
        const currentState = get();
        const closing = closeTabsUnderRoots(currentState, workspaceId, stalePaths);
        const closingTabs = currentState.tabs.filter((tab) => closing.closedIds.has(tab.id));
        if (!(await confirmDiscardTabs(closingTabs))) return;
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

  async recheckWorkspace(workspaceId) {
    const workspace = get().workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return null;
    const result = await recheckRoots(workspace, (path) => api.workspaceOpen(path));
    if (result.restored === 0) return { restored: 0, failed: result.failed };
    set((state) => {
      if (!state.workspaces.some((item) => item.id === workspaceId)) return {};
      return {
        workspaces: state.workspaces.map((item) => (item.id === workspaceId ? result.workspace : item)),
        // Open tabs and trees under the restored roots read their files again.
        ...bumpWorkspaceRevision(state, workspaceId),
      };
    });
    if (result.workspace.isGit) void get().refreshGit(workspaceId);
    schedulePersist();
    return { restored: result.restored, failed: result.failed };
  },

  dismissWorkspaceManage() {
    if (get().workspaceManage === null) return;
    set({ workspaceManage: null });
  },
});
