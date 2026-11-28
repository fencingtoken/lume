import type { StateCreator } from "zustand";
import type { CompareFileRef, FileStat, FsChangeEvent, Tab } from "@/types";
import { api, consumeOwnWrite, hasOwnWrites, ownWritesFor, type OwnWrite } from "@/lib/ipc";
import { WATCH_PATH_CAP } from "@/lib/watcherLimits";
import { normalizeSlashes, relativePath } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { scheduleCappedRecheck } from "@/store/cappedRecheck";
import type { StoreSet } from "@/store/types";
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

/**
 * How a watched change relates to Lume's own writes of that file:
 * - "own": the disk holds a version Lume wrote and the tab already shows it
 *   (the batch is the echo of a save): no reload, no notice.
 * - "own-stale": Lume wrote it (Git discard, a save elsewhere) but the tab
 *   shows an older version: reload, but without the "changed outside" notice.
 * - "external": anything else, including a file that is gone.
 */
export type WatchVerdict = "own" | "own-stale" | "external";

/**
 * Judge one path. `writes` are Lume's recent writes of it, oldest first, and
 * `savedMtime` the version the tab shows (undefined for comparisons). The
 * disk must match a write in both mtime and size: both sides truncate to the
 * same milliseconds (fs_write and fs_stat share the conversion, nanosecond APFS
 * times included), and the size catches an external edit in the same ms.
 */
export function classifyWatchedChange(
  savedMtime: number | undefined,
  disk: Pick<FileStat, "mtime" | "size"> | null,
  writes: readonly OwnWrite[],
): { verdict: WatchVerdict; matched: OwnWrite | null } {
  if (!disk) return { verdict: "external", matched: null };
  const index = writes.findIndex((write) => write.mtime === disk.mtime && write.size === disk.size);
  if (index < 0) return { verdict: "external", matched: null };
  const matched = writes[index];
  if (savedMtime === disk.mtime) return { verdict: "own", matched };
  // The probe raced a later save: the tab already shows a newer own write.
  if (savedMtime !== undefined && writes.slice(index + 1).some((write) => write.mtime === savedMtime)) {
    return { verdict: "own", matched };
  }
  return { verdict: "own-stale", matched };
}

/**
 * True only when the disk provably still holds the version the tab shows: the
 * viewer recorded the mtime and size it read (readStat), savedMtime still names
 * that read (a save or a re-check moves savedMtime on), and the stat matches
 * both. Anything else, a missing stat included, counts as changed.
 */
export function unchangedSinceRead(
  tab: Pick<Tab, "savedMtime" | "readStat">,
  disk: Pick<FileStat, "mtime" | "size"> | null,
): boolean {
  const read = tab.readStat;
  if (!read || !disk || tab.savedMtime !== read.mtime) return false;
  return disk.mtime === read.mtime && disk.size === read.size;
}

/** A clean tab that knows what it read: reloaded only if the disk moved on. */
interface PendingProbe {
  reloadToken: number;
  path: string;
}

/**
 * Second half of applyFsChange for clean file tabs with a recorded read: a
 * batch can describe a write the tab's read already saw (it was opened right
 * after the write, before the watcher reported it). Reloading then remounts
 * the viewer and drops the reader's scroll position for nothing. Stat the
 * files (metadata only) and reload only the tabs whose disk version differs.
 */
async function settleUnchanged(set: StoreSet, pending: Map<string, PendingProbe>): Promise<void> {
  const paths = [...new Set([...pending.values()].map((entry) => entry.path))];
  const stats = await api.statPaths(paths).catch(() => paths.map(() => null));
  const disk = new Map(paths.map((path, index) => [path, stats[index] ?? null]));
  set((current) => {
    let touched = false;
    let notice = false;
    const tabs = current.tabs.map((tab) => {
      const entry = pending.get(tab.id);
      // A tab reloaded meanwhile is left to its new read.
      if (!entry || (tab.reloadToken ?? 0) !== entry.reloadToken) return tab;
      if (unchangedSinceRead(tab, disk.get(entry.path) ?? null)) return tab;
      // Edits started while the disk was checked: flag, never reload under them.
      if (tab.dirty) {
        if (tab.externalChange) return tab;
        touched = true;
        return { ...tab, externalChange: true };
      }
      if (!current.settings.autoRefresh) return tab;
      touched = true;
      notice = true;
      return { ...tab, reloadToken: (tab.reloadToken ?? 0) + 1, externalChange: false };
    });
    if (!touched) return current;
    return { tabs, fsNotice: notice ? Date.now() : current.fsNotice };
  });
}

/** A touched tab whose paths Lume wrote recently: judged after a stat probe. */
interface PendingEcho {
  reloadToken: number;
  paths: string[];
}

/**
 * Second half of applyFsChange for tabs whose files Lume wrote itself: wait
 * for in-flight writes, stat the files (metadata only), then reload or flag
 * only what really changed. A tab reloaded meanwhile is left to its new read.
 */
async function settleOwnWrites(set: StoreSet, pending: Map<string, PendingEcho>): Promise<void> {
  const paths = [...new Set([...pending.values()].flatMap((entry) => entry.paths))];
  const writes = await ownWritesFor(paths);
  const stats = await api.statPaths(paths).catch(() => paths.map(() => null));
  const disk = new Map(paths.map((path, index) => [path, stats[index] ?? null]));
  const consumed: [string, OwnWrite][] = [];
  const judge = (tab: Tab, path: string): WatchVerdict => {
    const savedMtime = tab.target.kind === "file" ? tab.savedMtime : undefined;
    const { verdict, matched } = classifyWatchedChange(savedMtime, disk.get(path) ?? null, writes.get(path) ?? []);
    if (matched) consumed.push([path, matched]);
    return verdict;
  };
  set((current) => {
    let touched = false;
    let notice = false;
    const autoRefresh = current.settings.autoRefresh;
    const tabs = current.tabs.map((tab) => {
      const entry = pending.get(tab.id);
      if (!entry || (tab.reloadToken ?? 0) !== entry.reloadToken) return tab;
      const verdicts = entry.paths.map((path) => judge(tab, path));
      if (verdicts.every((verdict) => verdict === "own")) return tab;
      const external = verdicts.includes("external");
      if (tab.target.kind === "file" && tab.dirty) {
        if (tab.externalChange) return tab;
        touched = true;
        return { ...tab, externalChange: true };
      }
      if (!autoRefresh) return tab;
      touched = true;
      if (external) notice = true;
      return { ...tab, reloadToken: (tab.reloadToken ?? 0) + 1, externalChange: false };
    });
    if (!touched) return current;
    return { tabs, fsNotice: notice ? Date.now() : current.fsNotice };
  });
  for (const [path, write] of consumed) consumeOwnWrite(path, write);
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
    // Tabs whose files Lume itself wrote recently wait for a stat probe.
    const echoes = new Map<string, PendingEcho>();
    // Clean tabs that recorded what they read wait for one too.
    const probes = new Map<string, PendingProbe>();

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
          const sides = [tab.target.left, tab.target.right].filter(touches).map((ref) => ref.path);
          if (sides.length === 0) return tab;
          if (!autoRefresh) return tab;
          if (sides.every((path) => hasOwnWrites(path))) {
            echoes.set(tab.id, { reloadToken: tab.reloadToken ?? 0, paths: sides });
            return tab;
          }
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
        if ((tab.dirty || autoRefresh) && hasOwnWrites(tab.target.path)) {
          echoes.set(tab.id, { reloadToken: tab.reloadToken ?? 0, paths: [tab.target.path] });
          return tab;
        }
        // Unsaved edits win: never reload a dirty tab underneath the writer.
        // Mark it stale instead so the editor can offer Reload / Overwrite.
        if (tab.dirty) return tab.externalChange ? tab : { ...tab, externalChange: true };
        if (!autoRefresh) return tab;
        if (tab.readStat && tab.readStat.mtime === tab.savedMtime) {
          probes.set(tab.id, { reloadToken: tab.reloadToken ?? 0, path: tab.target.path });
          return tab;
        }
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
    if (echoes.size > 0) void settleOwnWrites(set, echoes).catch(() => undefined);
    if (probes.size > 0) void settleUnchanged(set, probes).catch(() => undefined);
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
