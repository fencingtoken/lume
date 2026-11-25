import { useEffect, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import { useAppStore } from "@/store/appStore";

export function restoreReading(view: EditorView, key: string): void {
  const saved = useAppStore.getState().reading[key];
  if (typeof saved !== "number" || saved <= 0) return;
  const scroller = view.scrollDOM;
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.min(saved, max);
}

/** Persist the reading position, debounced, on every editor instance. */
export function useReadingPersistence(
  viewRef: MutableRefObject<EditorView | null>,
  docVersion: number,
  tabId: string,
  setReading: (key: string, value: number) => void,
): void {
  useEffect(() => {
    const view = viewRef.current;
    if (!view || docVersion === 0) return;
    const key = "reading:" + tabId;
    let timer: number | null = null;
    const onScroll = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        setReading(key, Math.round(view.scrollDOM.scrollTop));
      }, 200);
    };
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      view.scrollDOM.removeEventListener("scroll", onScroll);
      if (timer !== null) {
        window.clearTimeout(timer);
        setReading(key, Math.round(view.scrollDOM.scrollTop));
      }
    };
  }, [docVersion, tabId, setReading]);
}
