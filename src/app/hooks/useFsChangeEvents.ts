import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import type { FsChangeEvent } from "@/types";
import { isTauri } from "@/lib/platform";
import { invalidatePrefetchedPaths } from "@/lib/filePrefetch";

/**
 * Batches arriving this close together are applied as one: a backlog the
 * watcher queued while the window was in the background (or a `git
 * checkout`) then costs one store update and one git refresh, not one each.
 */
const COALESCE_MS = 32;
/** After the page becomes visible again, held batches wait for idle time (at most this long). */
const RESUME_IDLE_MS = 300;

interface PendingBatch {
  paths: Set<string>;
  kinds: Set<string>;
}

/** Applies external file changes reported by the watchers to the store. */
export function useFsChangeEvents(): void {
  // External changes arrive as a native event in the desktop app and as a
  // CustomEvent in the browser mock, so the e2e suite can drive the same action.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const pending = new Map<string, PendingBatch>();
    let timer: number | null = null;
    let idle: number | null = null;

    const flush = () => {
      timer = null;
      idle = null;
      // Nobody sees a hidden window: hold the batches until it is shown.
      if (disposed || document.visibilityState === "hidden") return;
      const batches = Array.from(pending);
      pending.clear();
      const store = useAppStore.getState();
      for (const [workspace, batch] of batches) {
        const kind = batch.kinds.size === 1 ? batch.kinds.values().next().value! : "mixed";
        store.applyFsChange({ workspace, paths: Array.from(batch.paths), kind });
      }
    };
    const schedule = () => {
      if (timer !== null || idle !== null) return;
      timer = window.setTimeout(flush, COALESCE_MS);
    };
    const apply = (payload: FsChangeEvent | null | undefined) => {
      if (!payload || typeof payload.workspace !== "string" || !Array.isArray(payload.paths)) return;
      const paths = payload.paths.filter((path): path is string => typeof path === "string");
      // Tabs remount to reload below; they must read the disk again instead of
      // consuming a navigation prefetch taken before this change. Done at once,
      // so a file opened while the batch is held is not served stale bytes.
      invalidatePrefetchedPaths(paths);
      let batch = pending.get(payload.workspace);
      if (!batch) {
        batch = { paths: new Set(), kinds: new Set() };
        pending.set(payload.workspace, batch);
      }
      // A union keeps the cap semantics: a cut batch (WATCH_PATH_CAP paths)
      // stays at least that long, so consumers still re-read everything.
      for (const path of paths) batch.paths.add(path);
      batch.kinds.add(typeof payload.kind === "string" ? payload.kind : "modified");
      schedule();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden" || pending.size === 0) return;
      if (timer !== null || idle !== null) return;
      // Coming back: let the first frames paint before the held batches land.
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(flush, { timeout: RESUME_IDLE_MS });
      } else {
        timer = window.setTimeout(flush, COALESCE_MS);
      }
    };
    const onMockEvent = (event: Event) => {
      apply((event as CustomEvent<FsChangeEvent>).detail);
    };
    window.addEventListener("lume:fs-change", onMockEvent as EventListener);
    document.addEventListener("visibilitychange", onVisibility);
    if (isTauri) {
      void (async () => {
        try {
          const { listen } = await import("@tauri-apps/api/event");
          const stop = await listen<FsChangeEvent>("lume://fs-change", (event) =>
            apply(event.payload),
          );
          if (disposed) stop();
          else unlisten = stop;
        } catch {
          // Watching is an enhancement; manual refresh still works.
        }
      })();
    }
    return () => {
      disposed = true;
      unlisten?.();
      if (timer !== null) window.clearTimeout(timer);
      if (idle !== null) window.cancelIdleCallback(idle);
      window.removeEventListener("lume:fs-change", onMockEvent as EventListener);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
}
