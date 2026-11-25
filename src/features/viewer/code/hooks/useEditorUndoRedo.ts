import { useEffect, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { useAppStore } from "@/store/appStore";

/** Runs the shell's Undo / Redo menu commands in the focused or active viewer. */
export function useEditorUndoRedo(
  tabId: string,
  viewRef: MutableRefObject<EditorView | null>,
  hostRef: MutableRefObject<HTMLDivElement | null>,
): void {
  useEffect(() => {
    const handler = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command !== "undo" && command !== "redo") return;
      const view = viewRef.current;
      if (!view) return;
      // Cached viewers stay mounted; only the focused/active one may act.
      const focused = hostRef.current?.contains(document.activeElement) ?? false;
      const state = useAppStore.getState();
      const active = state.activeTabId === tabId || state.secondaryTabId === tabId;
      if (!focused && !active) return;
      (command === "undo" ? undo : redo)(view);
    };
    window.addEventListener("lume:editor-command", handler);
    return () => window.removeEventListener("lume:editor-command", handler);
  }, [tabId]);
}
