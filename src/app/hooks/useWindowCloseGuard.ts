import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { translate } from "@/i18n";
import { flushPendingDrafts } from "@/lib/drafts";

/** Upper bound for the final state save on quit: generous, since a few MB of
 * drafts can take a while, but a hung save must not block quitting forever. */
const FINAL_SAVE_TIMEOUT_MS = 10_000;

/**
 * Native window close / quit: confirm unsaved edits, flush drafts, persist
 * the final state (bounded), then destroy the window.
 */
export function useWindowCloseGuard(): void {
  useEffect(() => {
    if (!isTauri) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    // A second quit request (Dock "Quit" twice, ⌘Q during the prompt) joins
    // the running close flow instead of opening another prompt.
    let closing = false;
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const current = getCurrentWindow();
        const stop = await current.onCloseRequested(async (event) => {
          event.preventDefault();
          if (closing) return;
          closing = true;
          const state = useAppStore.getState();
          // Unsaved edits are never dropped silently on quit.
          if (state.tabs.some((tab) => tab.dirty)) {
            const { confirm } = await import("@tauri-apps/plugin-dialog");
            const confirmed = await confirm(translate(state.settings.language, "edit.unsavedQuit"), {
              title: "Lume",
              kind: "warning",
              okLabel: translate(state.settings.language, "common.confirm"),
              cancelLabel: translate(state.settings.language, "common.cancel"),
            });
            if (!confirmed) {
              closing = false;
              return;
            }
          }
          try {
            // Flush any debounced editor text before the forced persist so a
            // quit right after typing still restores the last keystrokes.
            flushPendingDrafts();
            // Wait for the final save (it queues behind any save in flight);
            // the bound only keeps a hung save from blocking the quit.
            await Promise.race([
              useAppStore.getState().persistNow(true),
              new Promise((resolve) => window.setTimeout(resolve, FINAL_SAVE_TIMEOUT_MS)),
            ]);
          } finally {
            await current.destroy();
          }
        });
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Closing without persistence is better than blocking the close.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
