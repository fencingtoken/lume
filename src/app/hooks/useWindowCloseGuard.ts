import { useEffect } from "react";
import { isTauri } from "@/lib/platform";
import { confirmUnsavedBeforeExit, persistBeforeExit } from "@/store/exitFlow";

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
          // Unsaved edits are never dropped silently on quit.
          if (!(await confirmUnsavedBeforeExit("edit.unsavedQuit"))) {
            closing = false;
            return;
          }
          try {
            await persistBeforeExit();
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
