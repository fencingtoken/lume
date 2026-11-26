import {
  useCallback,
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { EditorSelection, type EditorState, type SelectionRange } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useAppStore } from "@/store/appStore";
import type { NavLocation } from "@/store/navigationHistory";
import { resolveColumnOffset } from "@/features/codeintel/jumpTarget";
import { recordJumpOrigin, registerCodeNavigator } from "@/features/navigation/navigation";
import { buildLineAnchorDecorations, clampLine, lineFromHash, setLineAnchor } from "../editor";
import { jumpTo } from "../jumpScroll";
import { placeOf } from "../definitionCandidates";

export type RevealAt = (line: number, column?: number, name?: string) => void;

/**
 * Selection for a line target. With a column (code points or UTF-16 units)
 * or a name, the cursor lands on that identifier and selects it when the
 * column points at its start (definition targets).
 */
export function lineTargetSelection(
  state: EditorState,
  requested: number,
  column?: number,
  name?: string,
): { range: SelectionRange; lineFrom: number; lineNumber: number } {
  const lineNumber = clampLine(state, requested);
  const info = state.doc.line(lineNumber);
  const offset = column !== undefined || name ? resolveColumnOffset(info.text, column, name) : null;
  let range = EditorSelection.cursor(info.from);
  if (offset !== null) {
    const pos = info.from + offset;
    const word = state.wordAt(pos);
    range = word && word.from === pos ? EditorSelection.range(word.from, word.to) : EditorSelection.cursor(pos);
  }
  return { range, lineFrom: info.from, lineNumber };
}

/** Scroll effect that centres a line target, shared by mount and later reveals. */
export function lineTargetScroll(range: SelectionRange) {
  return EditorView.scrollIntoView(range, { y: "center", yMargin: 40 });
}
export type OriginAt = (pos?: number) => NavLocation | null;

interface CodeNavigationOptions {
  path: string;
  tabId: string;
  workspaceId: string;
  external: boolean | undefined;
  viewRef: MutableRefObject<EditorView | null>;
  setAnchor: Dispatch<SetStateAction<{ line: number; nonce: number } | null>>;
  anchorNonceRef: MutableRefObject<number>;
  /** Filled with the latest revealAt and originAt on every render. */
  revealAtRef: MutableRefObject<RevealAt>;
  originAtRef: MutableRefObject<OriginAt>;
}

/** Line reveal, jump origins, Go Back / Forward and outline symbol jumps. */
export function useCodeNavigation({
  path,
  tabId,
  workspaceId,
  external,
  viewRef,
  setAnchor,
  anchorNonceRef,
  revealAtRef,
  originAtRef,
}: CodeNavigationOptions) {
  /**
   * Reveal a line with the line-anchor flash; see lineTargetSelection. Near
   * targets in a visible document glide there (jumpScroll.ts), far ones cut.
   */
  const revealAt = useCallback((requested: number, column?: number, name?: string) => {
    const view = viewRef.current;
    if (!view) return;
    const { range, lineFrom, lineNumber } = lineTargetSelection(view.state, requested, column, name);
    jumpTo(view, range, [setLineAnchor.of(buildLineAnchorDecorations(lineFrom))]);
    anchorNonceRef.current += 1;
    setAnchor({ line: lineNumber, nonce: anchorNonceRef.current });
  }, [viewRef, setAnchor, anchorNonceRef]);
  revealAtRef.current = revealAt;

  const jumpToLine = useCallback((requested: number) => revealAt(requested), [revealAt]);

  /** History entry for a position in this document (the cursor by default). */
  const originAt = useCallback(
    (pos?: number): NavLocation | null => {
      const view = viewRef.current;
      if (!view || !path) return null;
      const place = placeOf(view, pos ?? view.state.selection.main.head);
      return { workspaceId, path, ...place, external: external || undefined };
    },
    [path, workspaceId, external],
  );
  originAtRef.current = originAt;

  const recordOrigin = useCallback(
    (pos?: number) => {
      const origin = originAtRef.current(pos);
      if (origin) recordJumpOrigin(origin);
    },
    [originAtRef],
  );

  // Go Back / Go Forward read the cursor of the focused viewer and reveal
  // places inside it without reopening the tab.
  useEffect(
    () =>
      registerCodeNavigator(tabId, {
        location: () => {
          const view = viewRef.current;
          return view ? placeOf(view, view.state.selection.main.head) : null;
        },
        reveal: (line, column) => revealAtRef.current(line, column),
      }),
    [tabId, revealAtRef],
  );

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId: string; line: number }>).detail;
      if (!detail || detail.tabId !== tabId) return;
      recordOrigin();
      jumpToLine(detail.line);
      viewRef.current?.focus();
    };
    window.addEventListener("lume:code-symbol-jump", handler);
    return () => window.removeEventListener("lume:code-symbol-jump", handler);
  }, [jumpToLine, recordOrigin, tabId]);

  return { revealAt, jumpToLine, originAt, recordOrigin };
}

interface LineTargetOptions {
  tabId: string;
  docVersion: number;
  revealToken: unknown;
  targetLine: number | undefined;
  targetColumn: number | undefined;
  revealAt: RevealAt;
  jumpToLine: (line: number) => void;
}

/** Reveals tab line targets and #L42 hashes once the editor exists. */
export function useLineTargetReveal({
  tabId,
  docVersion,
  revealToken,
  targetLine,
  targetColumn,
  revealAt,
  jumpToLine,
}: LineTargetOptions): void {
  // Jump to the requested line (and column) whenever a tab is revealed with one.
  useEffect(() => {
    if (docVersion === 0) return;
    const line = targetLine ?? lineFromHash(window.location.hash);
    if (line != null) revealAt(line, targetLine != null ? targetColumn : undefined);
    if (targetLine != null) useAppStore.getState().consumeLineTarget(tabId);
  }, [docVersion, revealToken, targetLine, targetColumn, revealAt, tabId]);

  // Support links like file://...#L42 while the viewer is already open.
  useEffect(() => {
    const onHashChange = () => {
      const line = lineFromHash(window.location.hash);
      if (line != null) jumpToLine(line);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [jumpToLine]);
}
