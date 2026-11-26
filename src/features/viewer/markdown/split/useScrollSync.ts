import { useEffect, useRef, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import {
  atScrollEnd,
  editorTopLine,
  lineForTop,
  previewAnchors,
  scrollEditorToLine,
  topForLine,
  withBounds,
  type SourceAnchor,
} from "./scrollSync";

export type SyncSide = "editor" | "preview";

export interface ScrollSyncApi {
  /** The pane the reader is driving; scrolls of the other pane are ignored. */
  claim: (side: SyncSide) => void;
  /** Re-aligns the preview to the editor (after a re-render or a jump). */
  syncPreview: () => void;
}

const DRIVER_EVENTS = ["wheel", "pointerdown", "keydown", "touchstart"] as const;

/**
 * Two-way scroll sync for Split mode. Only the pane the reader last touched
 * (wheel, pointer, key) drives: the scroll it causes in the other pane is
 * ignored, so the panes never feed back into each other.
 */
export function useScrollSync(
  enabled: boolean,
  view: EditorView | null,
  scroll: HTMLElement | null,
  content: HTMLElement | null,
  /** Changes when the preview HTML is replaced, so anchors are re-read. */
  revision: unknown,
): MutableRefObject<ScrollSyncApi> {
  const driverRef = useRef<SyncSide>("editor");
  const apiRef = useRef<ScrollSyncApi>({
    claim: (side) => {
      driverRef.current = side;
    },
    syncPreview: () => undefined,
  });

  useEffect(() => {
    if (!enabled || !view || !scroll || !content) return;
    let anchors: SourceAnchor[] | null = null;
    const getAnchors = () =>
      (anchors ??= withBounds(previewAnchors(scroll, content), view.state.doc.lines, scroll.scrollHeight));
    let frame = 0;
    let pending: SyncSide | null = null;

    const fromEditor = () => {
      const scroller = view.scrollDOM;
      const max = scroll.scrollHeight - scroll.clientHeight;
      if (scroller.scrollTop > 0 && atScrollEnd(scroller)) scroll.scrollTop = max;
      else scroll.scrollTop = Math.round(topForLine(getAnchors(), editorTopLine(view)));
    };
    const fromPreview = () => {
      const scroller = view.scrollDOM;
      if (scroll.scrollTop > 0 && atScrollEnd(scroll)) {
        scroller.scrollTop = scroller.scrollHeight;
        return;
      }
      scrollEditorToLine(view, lineForTop(getAnchors(), scroll.scrollTop));
    };
    const run = () => {
      frame = 0;
      const side = pending;
      pending = null;
      if (side === "editor") fromEditor();
      else if (side === "preview") fromPreview();
    };
    const schedule = (side: SyncSide) => {
      pending = side;
      if (frame === 0) frame = window.requestAnimationFrame(run);
    };
    const onEditorScroll = () => {
      if (driverRef.current === "editor") schedule("editor");
    };
    const onPreviewScroll = () => {
      if (driverRef.current === "preview") schedule("preview");
    };
    const claimEditor = () => {
      driverRef.current = "editor";
    };
    const claimPreview = () => {
      driverRef.current = "preview";
    };
    // Layout changes (re-render, images, diagrams, pane resize) move anchors.
    const resize = new ResizeObserver(() => {
      anchors = null;
      if (driverRef.current === "editor") schedule("editor");
    });
    resize.observe(content);
    resize.observe(scroll);

    view.scrollDOM.addEventListener("scroll", onEditorScroll, { passive: true });
    scroll.addEventListener("scroll", onPreviewScroll, { passive: true });
    for (const type of DRIVER_EVENTS) {
      view.dom.addEventListener(type, claimEditor, { passive: true, capture: true });
      scroll.addEventListener(type, claimPreview, { passive: true, capture: true });
    }
    apiRef.current.syncPreview = () => {
      anchors = null;
      driverRef.current = "editor";
      schedule("editor");
    };
    // A fresh preview (new text) re-aligns to the editor once.
    anchors = null;
    if (driverRef.current === "editor") schedule("editor");
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      resize.disconnect();
      view.scrollDOM.removeEventListener("scroll", onEditorScroll);
      scroll.removeEventListener("scroll", onPreviewScroll);
      for (const type of DRIVER_EVENTS) {
        view.dom.removeEventListener(type, claimEditor, { capture: true });
        scroll.removeEventListener(type, claimPreview, { capture: true });
      }
      apiRef.current.syncPreview = () => undefined;
    };
  }, [enabled, view, scroll, content, revision]);

  return apiRef;
}
