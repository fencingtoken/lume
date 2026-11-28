import type { StateCreator } from "zustand";
import type {
  PersistedSession,
  PersistedState,
  Tab,
  Workspace,
  WorkspaceKind,
  WorkspaceRoot,
} from "@/types";
import { api } from "@/lib/ipc";
import { translate } from "@/i18n";
import { DEFAULT_SETTINGS } from "@/lib/defaults";
import { baseName } from "@/lib/path";
import { DRAFT_MAX_BYTES, DRAFT_TOTAL_MAX_BYTES } from "@/lib/drafts";
import { isRestorableTarget } from "@/store/storeHelpers";
import type { AppState } from "@/store/appState";
import {
  collectPersistedDrafts,
  emptySession,
  hydratePersistedDrafts,
  persistState,
  publishDraftNotice,
  schedulePersist,
  sanitizeSettings,
} from "@/store/persistence";
import { syncOutsideGrants } from "@/store/dropOpen";
import { buildTab } from "@/store/tabHelpers";
import { pathKey, rootFromInfo } from "@/store/workspaceRoots";
import { serializeReview } from "@/store/slices/review";
import { specDisplayName } from "@/store/workspaceScopes";

export interface SessionSlice {
  hydrated: boolean;
  bootError: string | null;
  /**
   * Git blame annotations beside code and plain Markdown editors. One global
   * switch: it stays on across file switches and is restored after a restart.
   */
  blameOpen: boolean;
  setBlameOpen: (open: boolean) => void;
  toggleBlame: () => void;
  init: () => Promise<void>;
  persistNow: (force?: boolean) => Promise<void>;
}

export const createSessionSlice: StateCreator<AppState, [], [], SessionSlice> = (set, get) => ({
  hydrated: false,
  bootError: null,
  blameOpen: false,

  setBlameOpen(open) {
    if (get().blameOpen === open) return;
    set({ blameOpen: open });
    schedulePersist();
  },

  toggleBlame() {
    get().setBlameOpen(!get().blameOpen);
  },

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
        const built = buildTab(stored.workspaceId, stored.target, false);
        const tab: Tab = stored.outside ? { ...built, external: true, outside: true } : built;
        // Two entries for one target would share a runtime id (and a React key).
        if (restoredIds.has(tab.id)) continue;
        restoredIds.add(tab.id);
        tabs.push(tab);
      }

      // Outside files dropped from Finder: re-grant read access to their
      // folder before any viewer reads; a missing file keeps its tab and the
      // viewer shows "file not found".
      await Promise.all(
        tabs.map((tab) =>
          tab.outside && tab.target.kind === "file" ? api.grantReadDir(tab.target.path).catch(() => false) : false,
        ),
      );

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
        blameOpen: session.blameOpen === true,
        hydrated: true,
        welcomeOpen: workspaces.length === 0 || !hasSessionWorkspace,
      });
      // Review marks: a malformed blob is dropped inside hydrateReview.
      get().hydrateReview(session.reviewed);
      persistState.sessionLoaded = true;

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

  async persistNow(force = false) {
    if (!force && !persistState.pending && persistState.timer === null) return;
    if (persistState.timer !== null) {
      window.clearTimeout(persistState.timer);
      persistState.timer = null;
    }
    // Forced writes too: quitting during a slow boot (or after a failed
    // state_load, see init) must keep the saved session.
    if (!persistState.sessionLoaded) return;
    persistState.pending = false;
    const state = get();
    // Unsaved drafts ride in the session blob: the native state.json keeps the
    // session as opaque JSON, so no Rust schema change is needed and the browser
    // mock persists them in localStorage for free.
    const drafts = state.hydrated ? collectPersistedDrafts(state) : null;
    // Dependency tabs are transient; Finder files outside the workspaces stay.
    // Revision tabs (file-rev) are transient history views and are not saved.
    const persistedTabs = state.tabs.filter(
      (tab) => (!tab.external || tab.outside) && tab.target.kind !== "file-rev",
    );
    // Closed outside tabs lose their read grant (and are not re-granted on launch).
    syncOutsideGrants(state);
    const persistedIds = new Set(persistedTabs.map((tab) => tab.id));
    const persistedActiveTabs = Object.fromEntries(
      Object.entries(state.activeTabByWorkspace).filter(([, tabId]) => persistedIds.has(tabId)),
    );
    const session: PersistedSession = {
      activeWorkspaceId: state.activeWorkspaceId,
      tabs: persistedTabs.map((tab) => ({
        workspaceId: tab.workspaceId,
        target: tab.target,
        ...(tab.outside ? { outside: true } : {}),
      })),
      activeTabByWorkspace: persistedActiveTabs,
      expanded: state.expanded,
      reading: state.reading,
      sidebarView: state.sidebarView,
      sidebarOpen: state.sidebarOpen,
      outlineOpen: state.outlineOpen,
      terminalOpen: state.terminalOpen,
      blameOpen: state.blameOpen,
      // Always present: an empty array is what erases a draft after save/close.
      drafts: drafts?.drafts ?? [],
      reviewed: serializeReview(state.reviewMarks),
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
    persistState.saveChain = persistState.saveChain.then(async () => {
      try {
        await api.stateSave(payload);
      } catch {
        // Persisting state is best-effort.
      }
    });
    await persistState.saveChain;
  },
});
