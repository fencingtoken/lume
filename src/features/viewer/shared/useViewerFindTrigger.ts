import { useEffect, type RefObject } from "react";

export const FIND_EVENT = "lume:find";

/**
 * Subscribes a viewer surface to the app-wide Find command (Cmd+F outside a
 * focused CodeMirror editor, or Edit -> Find). Only fires when the viewer's
 * root element is connected, visible, inside the focused split pane, and the
 * user is not focused inside the terminal drawer.
 */
export function useViewerFindTrigger(
  rootRef: RefObject<HTMLElement | null>,
  onFind: () => void,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled) return;
    const handler = () => {
      const root = rootRef.current;
      if (!root || !root.isConnected) return;
      if (root.closest("[data-viewer-cache-layer][data-visible='false']")) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest(".app-terminal")) return;
      const pane = root.closest(".app-viewer__pane");
      if (pane && !pane.classList.contains("is-focused")) return;
      onFind();
    };
    window.addEventListener(FIND_EVENT, handler);
    return () => window.removeEventListener(FIND_EVENT, handler);
  }, [rootRef, onFind, enabled]);
}
