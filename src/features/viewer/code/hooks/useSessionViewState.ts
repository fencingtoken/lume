import { useEffect, useRef, type MutableRefObject } from "react";
import { EditorSelection, StateEffect, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { foldEffect, foldedRanges, forceParsing, unfoldEffect } from "@codemirror/language";
import {
  loadViewState,
  saveViewState,
  type FoldRange,
  type SessionViewState,
} from "./sessionViewState";

/**
 * Code viewer wiring for the path-keyed view state (sessionViewState.ts):
 * restore the cursor, the scroll offset and the folds of a file, and keep them
 * stored while the reader moves.
 *
 * A target a user just asked for (search hit, definition, name:12) always
 * wins: tabs opened that way carry a non-zero revealToken. Only a tab
 * restored from the session (revealToken 0) restores its saved view.
 */

/** Cursor to mount a restored editor with; a plain cursor, never a selection. */
export function restoreSelection(state: EditorState, restore: SessionViewState) {
  const lineNumber = Math.min(Math.max(1, restore.line), state.doc.lines);
  const info = state.doc.line(lineNumber);
  const offset = Math.min(Math.max(0, restore.column - 1), info.length);
  return EditorSelection.cursor(info.from + offset);
}

/**
 * Saved view of path, read once per mounted editor. Null when the tab was
 * opened at a live target (revealToken !== 0) or nothing was remembered.
 */
export function useRestoredView(
  path: string,
  revealToken: number,
  enabled: boolean,
): SessionViewState | null {
  const ref = useRef<{ path: string; value: SessionViewState | null } | null>(null);
  if (!ref.current || ref.current.path !== path) {
    ref.current = {
      path,
      value: enabled && revealToken === 0 ? loadViewState(path) : null,
    };
  }
  return ref.current.value;
}

/** Folded blocks of one editor as 1-based line ranges. */
function foldedLineRanges(view: EditorView): FoldRange[] {
  const ranges: FoldRange[] = [];
  const doc = view.state.doc;
  foldedRanges(view.state).between(0, doc.length, (from, to) => {
    ranges.push({ from: doc.lineAt(from).number, to: doc.lineAt(to).number });
  });
  return ranges;
}

/**
 * Apply the saved scroll offset and folds after the editor exists. Syntax
 * highlighting is asynchronous, so a fold can be rejected while the tree is
 * still unknown; a few cheap retries cover that without blocking the first
 * frame.
 */
export function applyRestoredView(view: EditorView, restore: SessionViewState): void {
  window.requestAnimationFrame(() => {
    if (!view.dom.isConnected) return;
    const scroller = view.scrollDOM;
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = Math.min(Math.max(0, restore.scrollTop), max);
    restoreFolds(view, restore.folds, 0);
  });
}

function restoreFolds(view: EditorView, folds: FoldRange[], attempt: number): void {
  if (folds.length === 0 || !view.dom.isConnected || attempt > 8) return;
  const doc = view.state.doc;
  const wanted: { from: number; to: number }[] = [];
  for (const fold of folds) {
    const from = doc.line(Math.min(Math.max(1, fold.from), doc.lines)).from;
    const to = doc.line(Math.min(Math.max(fold.from, fold.to), doc.lines)).to;
    if (to > from) wanted.push({ from, to });
  }
  if (wanted.length === 0) return;
  // foldable() reads the syntax tree; a small document can be parsed eagerly.
  if (doc.length <= 200_000) {
    try {
      forceParsing(view, doc.length, 500);
    } catch {
      // A parser that refuses is not worth blocking the restore for.
    }
  }
  const current = foldedRanges(view.state);
  const effects = wanted
    .filter((range) => {
      let covered = false;
      current.between(range.from, range.to, (start, end) => {
        if (start <= range.from && end >= range.to) covered = true;
      });
      return !covered;
    })
    .map((range) => foldEffect.of(range));
  if (effects.length > 0) view.dispatch({ effects });
  const missing = foldedRanges(view.state).size < wanted.length;
  if (missing) {
    window.setTimeout(() => restoreFolds(view, folds, attempt + 1), 40 + attempt * 80);
  }
}

const SAVE_DEBOUNCE_MS = 300;

interface ViewStateOptions {
  path: string;
  /** False for non-file targets (revisions share a worktree path with the file). */
  enabled: boolean;
  viewRef: MutableRefObject<EditorView | null>;
  /** Bumped when a new editor instance mounts; 0 means none yet. */
  docVersion: number;
}

/**
 * Keep the saved view of a file current: cursor and folds on edits/selection,
 * scroll offset on scroll (both debounced), plus one final write on unmount so
 * a tab switch keeps the exact position.
 */
export function useSessionViewState({ path, enabled, viewRef, docVersion }: ViewStateOptions): void {
  useEffect(() => {
    if (!enabled || !path || docVersion === 0) return;
    const view = viewRef.current;
    if (!view) return;
    let timer: number | null = null;
    let disposed = false;
    let last: SessionViewState | null = null;

    const capture = (): SessionViewState | null => {
      if (disposed || viewRef.current !== view) return last;
      const selection = view.state.selection.main;
      const info = view.state.doc.lineAt(selection.head);
      last = {
        line: info.number,
        column: selection.head - info.from + 1,
        scrollTop: Math.round(view.scrollDOM.scrollTop),
        folds: foldedLineRanges(view),
        updatedAt: Date.now(),
      };
      return last;
    };
    /** Snapshot now (every event, cheap) and write it later. */
    const touch = () => {
      last = capture() ?? last;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (last) saveViewState(path, last);
      }, SAVE_DEBOUNCE_MS);
    };

    const listener = EditorView.updateListener.of((update) => {
      const foldChanged = update.transactions.some((transaction) =>
        transaction.effects.some((effect) => effect.is(foldEffect) || effect.is(unfoldEffect)),
      );
      if (update.selectionSet || update.docChanged || foldChanged) touch();
    });
    view.dispatch({ effects: StateEffect.appendConfig.of(listener) });
    view.scrollDOM.addEventListener("scroll", touch, { passive: true });

    touch();

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      view.scrollDOM.removeEventListener("scroll", touch);
      // The mount effect (declared later) destroys this view after this
      // cleanup, and destroying it resets scrollTop; write the last snapshot
      // instead of reading the dying DOM.
      if (last) saveViewState(path, last);
      disposed = true;
    };
  }, [docVersion, enabled, path, viewRef]);
}
