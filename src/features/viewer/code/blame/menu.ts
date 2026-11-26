import type { EditorView } from "@codemirror/view";
import { blameActionsAt } from "./controller";

/** Blame entries of the editor context menu (see contextMenu.ts). */
export interface BlameMenuActions {
  /** Annotations are on (label "Hide" instead of "Show"). */
  open: boolean;
  /** The toggle is offered only when this tab can be annotated. */
  toggle?: () => void;
  openCommit?: () => void;
  showBefore?: () => void;
}

/**
 * Menu actions for the line under the pointer (or the cursor): the toggle,
 * and the line's commit and earlier version while annotations are shown.
 */
export function blameMenuActions(
  view: EditorView | null,
  pos: number | null,
  open: boolean,
  available: boolean,
  toggle: () => void,
): BlameMenuActions | undefined {
  if (!view) return undefined;
  const head = pos ?? view.state.selection.main.head;
  const line = view.state.doc.lineAt(Math.min(head, view.state.doc.length)).number;
  const actions = open ? blameActionsAt(view, line) : null;
  return {
    open,
    toggle: available || open ? toggle : undefined,
    openCommit: actions?.openCommit,
    showBefore: actions?.showBefore ?? undefined,
  };
}
