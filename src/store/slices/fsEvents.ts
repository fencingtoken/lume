import type { StateCreator } from "zustand";
import type { CompareFileRef, FsChangeEvent } from "@/types";
import { WATCH_PATH_CAP } from "@/lib/watcherLimits";
import { normalizeSlashes, relativePath } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { scheduleCappedRecheck } from "@/store/cappedRecheck";
import { pathKey, rootPathForFile, rootsOf } from "@/store/workspaceRoots";

/**
 * Watcher-driven git refreshes, one in flight per workspace: batches that land
 * while a status pass runs ask for a single follow-up pass instead of one
 * concurrent pass each (a backlog after the window comes back, a checkout).
 */
const gitRefreshes = new Map<string, { again: boolean }>();

function refreshGitAfterChange(get: () => AppState, workspaceId: string): void {
  const running = gitRefreshes.get(workspaceId);
  if (running) {
    running.again = true;
    return;
  }
  const entry = { again: false };
  gitRefreshes.set(workspaceId, entry);
  void (async () => {
    try {
      do {
        entry.again = false;
        await get().refreshGit(workspaceId);
      } while (entry.again);
    } catch {
      // A failed pass leaves the last status; the next batch tries again.
    } finally {
      gitRefreshes.delete(workspaceId);
    }
  })();
}

export interface FsEventsSlice {
  /** Monotonic per-workspace filesystem revision; tree/index reload when it changes. */
  fsRevision: Record<string, number>;
  /** Last time an external change was observed for a workspace (ms epoch). */
  fsChangedAt: Record<string, number>;
  /** Workspace-relative paths from the last batch, for debugging and stale hints. */
  fsChangedPaths: Record<string, string[]>;
  /** Timestamp of the last "File updated" toast; null when nothing is showing. */
  fsNotice: number | null;
  applyFsChange: (event: FsChangeEvent) => void;
  dismissFsNotice: () => void;
}

export const createFsEventsSlice: StateCreator<AppState, [], [], FsEventsSlice> = (set, get) => ({
  fsRevision: {},
  fsChangedAt: {},
  fsChangedPaths: {},
  fsNotice: null,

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
      if (workspace.isGit || workspace.kind === "workspace") refreshGitAfterChange(get, workspace.id);
    }
  },

  dismissFsNotice() {
    if (get().fsNotice === null) return;
    set({ fsNotice: null });
  },
});
