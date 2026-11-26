import type { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

/**
 * Keeps the screen still while a block reveals: the line at anchorPos stays at
 * the same y after the dispatched selection swaps the widget for its source.
 * screenY (a pointer y) stands in for the line's current top when the line is
 * still hidden inside the widget: the line is centred on it instead.
 */
export function revealKeepingLine(view: EditorView, anchorPos: number, selection: EditorSelection, screenY?: number): void {
  const before = screenY !== undefined ? screenY - view.defaultLineHeight / 2 : (view.coordsAtPos(anchorPos)?.top ?? null);
  view.dispatch({ selection, userEvent: "select" });
  view.focus();
  if (before === null) return;
  view.requestMeasure({
    read: () => view.coordsAtPos(anchorPos)?.top ?? null,
    write: (after) => {
      if (after !== null && Math.abs(after - before) > 0.5) view.scrollDOM.scrollTop += after - before;
    },
  });
}

