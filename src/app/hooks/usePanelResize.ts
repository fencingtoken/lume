import { useEffect, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";
import { trackPointerDrag } from "@/app/pointerDrag";
import type { AppSettings } from "@/types";

// Resize handles write the live size straight to these elements (see
// pointerDrag.ts), so a drag never re-renders the shell on pointermove.
// React state, the store and localStorage only get the value on release.

type UpdateSettings = (patch: Partial<AppSettings>) => void;

/** Drag the terminal drawer's top edge; commits the height on release. */
export function useTerminalResize(
  terminalHeight: number,
  setTerminalHeight: (height: number) => void,
  updateSettings: UpdateSettings,
) {
  const [resizingTerminal, setResizingTerminal] = useState(false);
  const terminalRef = useRef<HTMLElement | null>(null);
  // The drag start value; read by the drag effect without re-subscribing.
  const terminalHeightRef = useRef(terminalHeight);
  terminalHeightRef.current = terminalHeight;

  useEffect(() => {
    if (!resizingTerminal) return;
    const start = terminalHeightRef.current;
    let live = start;
    return trackPointerDrag({
      cursor: "row-resize",
      onMove: (event) => {
        live = Math.round(Math.min(620, Math.max(140, window.innerHeight - event.clientY - 26)));
        const section = terminalRef.current;
        if (!section) return;
        section.style.height = live + "px";
        section.style.setProperty("--terminal-height", live + "px");
      },
      onEnd: () => {
        setResizingTerminal(false);
        if (live === start) return;
        setTerminalHeight(live);
        updateSettings({ terminalHeight: live });
      },
    });
  }, [resizingTerminal, updateSettings]);

  return { resizingTerminal, setResizingTerminal, terminalRef };
}

/** Drag the sidebar's right edge; commits the width on release. */
export function useSidebarResize(
  sidebarWidth: number,
  setSidebarWidth: (width: number) => void,
  updateSettings: UpdateSettings,
) {
  const [resizing, setResizing] = useState(false);
  const sidebarRef = useRef<HTMLElement | null>(null);
  // The drag start value; read by the drag effect without re-subscribing.
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  useEffect(() => {
    if (!resizing) return;
    const start = sidebarWidthRef.current;
    let live = start;
    return trackPointerDrag({
      cursor: "col-resize",
      onMove: (event) => {
        // Closing the sidebar mid-drag (⌘B) must not paint it open again.
        if (!useAppStore.getState().sidebarOpen) return;
        live = Math.round(Math.min(460, Math.max(220, event.clientX - 50)));
        const aside = sidebarRef.current;
        if (!aside) return;
        aside.style.width = live + "px";
        aside.style.setProperty("--sidebar-width", live + "px");
      },
      onEnd: () => {
        setResizing(false);
        if (live === start) return;
        setSidebarWidth(live);
        updateSettings({ sidebarWidth: live });
      },
    });
  }, [resizing, updateSettings]);

  return { resizing, setResizing, sidebarRef };
}
