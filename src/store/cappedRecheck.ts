import type { Tab } from "@/types";
import { api } from "@/lib/ipc";
import type { StoreGet, StoreSet } from "@/store/types";
import { isSameOrInside, pathKey, rootPathForFile } from "@/store/workspaceRoots";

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
export function scheduleCappedRecheck(get: StoreGet, set: StoreSet, rootKey: string): void {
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
      // reloading again on every later capped batch; externalReload tells the
      // remounted viewer that this mtime came from outside (change highlight).
      const reloadToken = (tab.reloadToken ?? 0) + 1;
      return { ...tab, reloadToken, externalChange: false, savedMtime: hit.mtime, externalReload: reloadToken };
    });
    if (!touched) return current;
    return { tabs, fsNotice: reloaded ? Date.now() : current.fsNotice };
  });
}
