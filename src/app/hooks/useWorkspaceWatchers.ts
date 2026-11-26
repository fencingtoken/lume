import { useEffect, useRef, useState } from "react";
import { rootsOf, useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { api } from "@/lib/ipc";
import type { Tab, Workspace } from "@/types";

/** Bound for the open-tab list sent to one watcher (MAX_OPEN in file_watcher.rs). */
const WATCH_OPEN_CAP = 500;

/** Sorted absolute file paths shown by the open tabs. */
function openTabPaths(tabs: readonly Tab[]): string[] {
  const paths = new Set<string>();
  for (const { target } of tabs) {
    if (target.kind === "file" || target.kind === "git-diff") {
      paths.add(target.path);
    } else if (target.kind === "file-diff") {
      paths.add(target.left.path);
      paths.add(target.right.path);
    }
    // file-rev tabs show a commit's version, which never changes: not watched.
  }
  return Array.from(paths).sort();
}

interface WorkspaceWatcherOptions {
  workspaces: Workspace[];
  hydrated: boolean;
  ignorePatterns: string[];
  showIgnored: boolean;
}

/** Keeps the native file watchers in step with the workspaces and open tabs. */
export function useWorkspaceWatchers({
  workspaces,
  hydrated,
  ignorePatterns,
  showIgnored,
}: WorkspaceWatcherOptions): void {
  // Watched root -> the filter last sent to its watcher (see the watcher effect).
  const watchedPaths = useRef<Map<string, string>>(new Map());

  // Open tab paths for the watchers' exemption lists. Read from the store
  // directly, so opening or switching tabs neither re-renders the shell nor
  // reconfigures a watcher until the set of paths actually changes. A newly
  // opened path is sent at once (a change right after opening must not be
  // filtered out); only removals are debounced, as closing is never urgent.
  const [openPaths, setOpenPaths] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!isTauri) return;
    let timer: number | null = null;
    let sent = new Set<string>();
    const send = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      const paths = openTabPaths(useAppStore.getState().tabs);
      if (paths.length === sent.size && paths.every((path) => sent.has(path))) return;
      sent = new Set(paths);
      setOpenPaths(paths);
    };
    const schedule = () => {
      const paths = openTabPaths(useAppStore.getState().tabs);
      if (paths.some((path) => !sent.has(path))) {
        send();
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(send, 300);
    };
    schedule();
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.tabs !== previous.tabs) schedule();
    });
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  // Keep one read-only watcher per available workspace. Deriving the desired set
  // from the workspace list makes init, add, remove and "folder unavailable"
  // transitions idempotent: only the diff starts or stops a native watcher.
  useEffect(() => {
    if (!isTauri || !hydrated) return;
    // One watcher per *root*: a multi-root group watches every folder it owns,
    // and two workspaces sharing a folder share the same single watcher.
    // Each watcher drops what its tree hides: the same patterns the tree lists
    // with (settings + the workspace's own), unless ignored files are shown.
    // A folder shared by two workspaces keeps only the patterns both hide, so
    // a change visible in either tree still arrives.
    const wanted = new Map<string, string[]>();
    const want = (path: string, ignore: string[]) => {
      const previous = wanted.get(path);
      wanted.set(path, previous ? previous.filter((pattern) => ignore.includes(pattern)) : ignore);
    };
    for (const item of workspaces) {
      const ignore = [...ignorePatterns, ...(item.ignore ?? [])];
      const roots = rootsOf(item);
      if (roots.length > 0) {
        for (const root of roots) {
          if (root.available !== false) want(root.path, ignore);
        }
      } else if (item.available !== false) {
        want(item.path, ignore);
      }
    }
    for (const path of Array.from(watchedPaths.current.keys())) {
      if (wanted.has(path)) continue;
      watchedPaths.current.delete(path);
      void api.fsWatchStop(path).catch(() => undefined);
    }
    for (const [path, ignore] of wanted) {
      // Open tabs below this root report even when a rule hides them.
      const prefix = path.endsWith("/") ? path : path + "/";
      const open = openPaths.filter((item) => item.startsWith(prefix)).slice(0, WATCH_OPEN_CAP);
      const filterKey = (showIgnored ? "1" : "0") + ignore.join("\u0000") + "\u0001" + open.join("\u0000");
      const sent = watchedPaths.current.get(path);
      if (sent === filterKey) continue;
      watchedPaths.current.set(path, filterKey);
      if (sent === undefined) {
        void api.fsWatchStart(path, ignore, showIgnored, open).catch(() => {
          watchedPaths.current.delete(path);
        });
      } else {
        // The tree re-lists on its own when these settings change; the watcher
        // only needs the new filter, without a restart.
        void api.fsWatchConfigure(path, ignore, showIgnored, open).catch(() => undefined);
      }
    }
  }, [workspaces, hydrated, ignorePatterns, showIgnored, openPaths]);

  useEffect(() => {
    const watched = watchedPaths.current;
    return () => {
      for (const path of watched.keys()) void api.fsWatchStop(path).catch(() => undefined);
      watched.clear();
    };
  }, []);
}
