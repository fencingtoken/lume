import { useEffect, type MutableRefObject } from "react";
import type { StateEffect, Text } from "@codemirror/state";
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
  token: number;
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
  if (!diff) return { hunks: null, scrollTo: base.scroll };
  const scrollTo = base.scroll && diff.changes ? base.scroll.map(diff.changes) ?? null : null;
  return { hunks: ownWrite ? null : diff.hunks, scrollTo };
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
      rememberReloadBase(tabId, { doc: view.state.doc, scroll, token });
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
      rememberReloadBase(tabId, { doc: view.state.doc, scroll, token });
    };
  }, [docVersion, tabId, token]);
}
