import { useEffect } from "react";
import { isTauri } from "@/lib/platform";
import { runMenuCommand } from "@/app/menuCommands";

/**
 * Routes native menu commands (and the browser mock's, and the command
 * palette's menu-only entries) to the store. The mapping lives in
 * `app/menuCommands` so both platforms share one implementation.
 */
export function useNativeMenu(): void {
  useEffect(() => {
    // The browser mock and the Windows command palette have no native menu;
    // both drive the same handler through a CustomEvent.
    const onMenu = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "string") runMenuCommand(detail);
    };
    window.addEventListener("lume:menu", onMenu as EventListener);
    if (!isTauri) {
      return () => window.removeEventListener("lume:menu", onMenu as EventListener);
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const stop = await listen<string>("lume://menu", (event) => runMenuCommand(event.payload));
        if (disposed) stop();
        else unlisten = stop;
      } catch {
        // Native menu events are an enhancement; JS shortcuts still work.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("lume:menu", onMenu as EventListener);
    };
  }, []);
}
