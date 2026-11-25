import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import type { FsChangeEvent } from "@/types";
import { isTauri } from "@/lib/platform";
import { invalidatePrefetchedPaths } from "@/lib/filePrefetch";

/** Applies external file changes reported by the watchers to the store. */
export function useFsChangeEvents(): void {
  // External changes arrive as a native event in the desktop app and as a
  // CustomEvent in the browser mock, so the e2e suite can drive the same action.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const apply = (payload: FsChangeEvent | null | undefined) => {
      if (!payload || typeof payload.workspace !== "string" || !Array.isArray(payload.paths)) return;
      // Tabs remount to reload below; they must read the disk again instead of
      // consuming a navigation prefetch taken before this change.
      invalidatePrefetchedPaths(payload.paths.filter((path): path is string => typeof path === "string"));
      useAppStore.getState().applyFsChange(payload);
    };
    const onMockEvent = (event: Event) => {
      apply((event as CustomEvent<FsChangeEvent>).detail);
    };
    window.addEventListener("lume:fs-change", onMockEvent as EventListener);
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
      window.removeEventListener("lume:fs-change", onMockEvent as EventListener);
    };
  }, []);
}
