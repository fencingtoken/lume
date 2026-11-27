import { useEffect, type MutableRefObject } from "react";
import { EditorSelection, type ChangeSet, type StateEffect, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { reloadDiff, type LineHunk } from "../changeDiff";

/**
 * What a viewer showed before an external reload remounted it. The viewer is
 * keyed by tab id + reloadToken, so the old instance is gone by the time the
 * new text arrives; this registry carries its document (an immutable CodeMirror
 * Text, no copy) and its last scroll snapshot across the remount.
 */
interface ReloadBase {
  doc: Text;
  scroll: StateEffect<unknown> | null;
  /** Cursors and selections, mapped into the reloaded text on mount. */
  selection?: EditorSelection;
  token: number;
}

/**
 * Carry the old selection (every range) into the new text. A cursor inside a
 * region the external edit replaced lands at the start of that change; without
 * a change set (coarse diff) positions are clamped to the new length.
 */
export function mapReloadSelection(selection: EditorSelection, changes: ChangeSet | null, length: number): EditorSelection {
  const map = (pos: number) => (changes ? changes.mapPos(pos, -1) : Math.min(pos, length));
  return EditorSelection.create(
    selection.ranges.map((range) => {
      // An empty range built from one position can carry an undefined head;
      // mapping that would produce an invalid range, so treat it as a cursor.
      const head = (range.head as number | undefined) ?? range.anchor;
      return EditorSelection.range(map(range.anchor), map(head));
    }),
    selection.mainIndex,
  );
}

const bases = new Map<string, ReloadBase>();
const BASE_CAP = 24;

export function rememberReloadBase(tabId: string, base: ReloadBase): void {
  bases.delete(tabId);
  bases.set(tabId, base);
  if (bases.size > BASE_CAP) {
    const oldest = bases.keys().next().value;
    if (oldest !== undefined) bases.delete(oldest);
  }
}

/**
 * True when a reload shows the reader's own write (save, search-and-replace):
 * the loaded mtime is the one the tab recorded before the remount. A reload
 * the capped watcher recheck caused records the disk mtime too, but marks
 * itself with `externalReload`, so it still highlights.
 */
export function isOwnWrite(
  loadedMtime: number | undefined,
  mountSavedMtime: number | undefined,
  tab: { reloadToken?: number; externalReload?: number },
): boolean {
  if (loadedMtime !== mountSavedMtime) return false;
  return tab.externalReload === undefined || tab.externalReload !== (tab.reloadToken ?? 0);
}

export interface ReloadPlan {
  /** Hunks to mark; null when nothing should be highlighted. */
  hunks: LineHunk[] | null;
  /** The old scroll anchor mapped into the new text. */
  scrollTo: StateEffect<unknown> | null;
  /** The old selection mapped into the new text; null when none was kept. */
  selection: EditorSelection | null;
}

/**
 * Plan for a viewer mounting with reloadToken `token`. Only a newer token
 * than the remembered one is a reload; `ownWrite` (the tab already records the
 * new file's mtime: a save or search-and-replace by the reader) keeps the
 * scroll anchor but marks nothing.
 */
export function takeReloadPlan(tabId: string, token: number, doc: Text, ownWrite: boolean): ReloadPlan | null {
  const base = bases.get(tabId);
  if (!base || base.token >= token) return null;
  bases.delete(tabId);
  const diff = reloadDiff(base.doc, doc);
  if (!diff) return { hunks: null, scrollTo: base.scroll, selection: base.selection ?? null };
  const scrollTo = base.scroll && diff.changes ? base.scroll.map(diff.changes) ?? null : null;
  const selection = base.selection ? mapReloadSelection(base.selection, diff.changes, doc.length) : null;
  return { hunks: ownWrite ? null : diff.hunks, scrollTo, selection };
}

/**
 * Keeps the registry entry for this viewer current: the scroll snapshot on
 * every scroll (one rAF at most), the document when the viewer goes away.
 */
export function useReloadBase(
  viewRef: MutableRefObject<EditorView | null>,
  docVersion: number,
  tabId: string,
  token: number,
): void {
  useEffect(() => {
    const view = viewRef.current;
    if (!view || docVersion === 0) return;
    let scroll: StateEffect<unknown> | null = null;
    let frame = 0;
    const capture = () => {
      frame = 0;
      if (view.scrollDOM.clientHeight > 0) scroll = view.scrollSnapshot();
      rememberReloadBase(tabId, { doc: view.state.doc, scroll, selection: view.state.selection, token });
    };
    const onScroll = () => {
      if (frame === 0) frame = window.requestAnimationFrame(capture);
    };
    // After the mount scroll (restore or anchor) has been applied.
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(capture);
    });
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      view.scrollDOM.removeEventListener("scroll", onScroll);
      // The DOM may already be detached: keep the last measured snapshot.
      rememberReloadBase(tabId, { doc: view.state.doc, scroll, selection: view.state.selection, token });
    };
  }, [docVersion, tabId, token]);
}
