import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import type { FileContent } from "@/types";
import { useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import { extractCodeSymbols } from "@/features/codeintel/symbols";

interface CodeSymbolsOptions {
  path: string;
  tabId: string;
  status: "loading" | "ready" | "error";
  content: FileContent | null;
  docVersion: number;
  viewRef: MutableRefObject<EditorView | null>;
}

/**
 * Publishes the document's symbols to the outline on load and, debounced,
 * while editing. Returns the debounced publisher for document changes.
 */
export function useCodeSymbols({ path, tabId, status, content, docVersion, viewRef }: CodeSymbolsOptions) {
  const symbolTimerRef = useRef<number | null>(null);

  const publishSymbols = useCallback(
    (text: string) => {
      if (!path) {
        useOutlineStore.getState().clearCodeSymbols(tabId);
        return;
      }
      useOutlineStore.getState().setCodeSymbols(tabId, extractCodeSymbols(path, text));
    },
    [path, tabId],
  );

  const scheduleSymbols = useCallback(
    (text: string) => {
      if (symbolTimerRef.current !== null) window.clearTimeout(symbolTimerRef.current);
      symbolTimerRef.current = window.setTimeout(() => {
        symbolTimerRef.current = null;
        publishSymbols(text);
      }, 250);
    },
    [publishSymbols],
  );

  useEffect(() => {
    if (status !== "ready") return;
    const text = viewRef.current?.state.doc.toString() ?? content?.content ?? "";
    publishSymbols(text);
  }, [status, content, docVersion, publishSymbols]);

  useEffect(() => {
    return () => {
      if (symbolTimerRef.current !== null) window.clearTimeout(symbolTimerRef.current);
      useOutlineStore.getState().clearCodeSymbols(tabId);
    };
  }, [tabId]);

  return scheduleSymbols;
}
