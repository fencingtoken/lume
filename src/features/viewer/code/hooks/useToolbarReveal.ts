import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

/*
 * The floating toolbar (.code-toolbar, top-right of .code-root) floats over
 * the first rows of the document and reserves no space above line 1. It shows
 * only while the pointer is near it (or it has focus, or a panel it opened is
 * up: see CodeToolbar), so reading anywhere else in the file never has text
 * under it. The decision is written to .code-root as data-toolbar-near and
 * read by code.css; it never re-renders React.
 */

/** Room around the toolbar box that still counts as "near" (px). */
export const NEAR_LEFT = 48;
export const NEAR_BOTTOM = 24;

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Whether a pointer at (x, y) is near the toolbar: inside its box grown by
 * NEAR_LEFT to the left and NEAR_BOTTOM below, and up to the pane's top and
 * right edges (the toolbar hugs that corner, so the strip between them counts).
 */
export function nearToolbar(x: number, y: number, toolbar: Box, root: Box): boolean {
  return x >= toolbar.left - NEAR_LEFT && x <= root.right && y >= root.top && y <= toolbar.bottom + NEAR_BOTTOM;
}

/** Pointer handlers for .code-root that keep data-toolbar-near up to date. */
export function useToolbarReveal() {
  const frame = useRef(0);
  const point = useRef<{ root: HTMLElement; x: number; y: number } | null>(null);

  const write = useCallback((root: HTMLElement, near: boolean) => {
    const value = near ? "true" : "false";
    if (root.dataset.toolbarNear !== value) root.dataset.toolbarNear = value;
  }, []);

  const apply = useCallback(() => {
    frame.current = 0;
    const current = point.current;
    if (!current) return;
    const toolbar = current.root.querySelector<HTMLElement>(":scope > .code-toolbar");
    if (!toolbar) {
      write(current.root, false);
      return;
    }
    write(
      current.root,
      nearToolbar(current.x, current.y, toolbar.getBoundingClientRect(), current.root.getBoundingClientRect()),
    );
  }, [write]);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      // Touch has no hover; a held button is a drag (selection, scrollbar): the
      // toolbar keeps its state instead of flashing over the text being selected.
      if (event.pointerType === "touch" || event.buttons !== 0) return;
      point.current = { root: event.currentTarget, x: event.clientX, y: event.clientY };
      if (!frame.current) frame.current = window.requestAnimationFrame(apply);
    },
    [apply],
  );

  const onPointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (frame.current) window.cancelAnimationFrame(frame.current);
      frame.current = 0;
      point.current = null;
      write(event.currentTarget, false);
    },
    [write],
  );

  useEffect(
    () => () => {
      if (frame.current) window.cancelAnimationFrame(frame.current);
    },
    [],
  );

  return { onPointerMove, onPointerLeave };
}
