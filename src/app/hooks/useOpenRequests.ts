import { useEffect } from "react";
import { api, onOpenRequest } from "@/lib/ipc";
import { baseName } from "@/lib/path";
import { translate } from "@/i18n";
import { useAppStore } from "@/store/appStore";

/**
 * Paths the system asks Lume to open (Finder "Open With", `open -a Lume`,
 * the `lume` command). They follow the rules of a Finder drop on the preview
 * area (`planDrop` / `openDroppedEntries`): folders are added or switched to
 * or revealed, files open as tabs, outside files as read-only tabs or a
 * standalone file. Requests run one after another in arrival order.
 */
let chain: Promise<void> = Promise.resolve();

async function openRequested(paths: string[]): Promise<void> {
  if (!paths.length) return;
  // The native side granted these paths like a drop, so describing them
  // answers exactly the ones that still exist.
  const entries = await api.dropDescribe(paths).catch(() => []);
  const known = new Set(entries.map((entry) => entry.path));
  const missing = paths.filter((path) => !known.has(path));
  const store = useAppStore.getState();
  if (entries.length) await store.openDroppedEntries(entries);
  const language = useAppStore.getState().settings.language;
  if (missing.length === 1) {
    store.setWorkspaceError(translate(language, "explorer.drop.failed", { name: baseName(missing[0]) }));
  } else if (missing.length > 1) {
    store.setWorkspaceError(translate(language, "explorer.drop.failedMany", { count: missing.length }));
  }
}

function enqueue(paths: string[]): void {
  chain = chain.then(() => openRequested(paths)).catch(() => undefined);
}

/**
 * Once the session is restored: listen for open requests, then tell the
 * native side the renderer is ready, which hands over the requests that
 * arrived before (a cold launch by "Open With").
 */
export function useOpenRequests(hydrated: boolean): void {
  useEffect(() => {
    if (!hydrated) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        const unlisten = await onOpenRequest((request) => enqueue(request.paths));
        if (disposed) {
          unlisten();
          return;
        }
        stop = unlisten;
        const queued = await api.openRequestsReady();
        enqueue(queued.paths);
      } catch {
        // Opening from Finder is an enhancement; the app works without it.
      }
    })();
    return () => {
      disposed = true;
      stop?.();
    };
  }, [hydrated]);
}
