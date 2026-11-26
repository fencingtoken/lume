import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import type { FileContent } from "@/types";
import { useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import { extractCodeSymbols } from "@/features/codeintel/symbols";
import { tsOutlineSymbols } from "@/features/codeintel/ts/tsProvider";
import { isTsPath } from "@/features/codeintel/ts/tsResolve";
import { isJavaPath, javaOutlineSymbols } from "@/features/codeintel/java/javaProvider";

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
  // Bumped per publish and on unmount: a slower native outline must not
  // replace a newer one or reach a closed tab.
  const outlineSeqRef = useRef(0);

  const publishSymbols = useCallback(
    (text: string) => {
      const seq = ++outlineSeqRef.current;
      if (!path) {
        useOutlineStore.getState().clearCodeSymbols(tabId);
        return;
      }
      // The sync outline paints at once; for TS/JS the native scanner
      // (members, object-literal members) replaces it when it answers.
      useOutlineStore.getState().setCodeSymbols(tabId, extractCodeSymbols(path, text));
      if (!isTsPath(path) && !isJavaPath(path)) return;
      void (isJavaPath(path) ? javaOutlineSymbols(path, text) : tsOutlineSymbols(path, text)).then((symbols) => {
        if (symbols && seq === outlineSeqRef.current) useOutlineStore.getState().setCodeSymbols(tabId, symbols);
      });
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
      outlineSeqRef.current += 1;
      useOutlineStore.getState().clearCodeSymbols(tabId);
    };
  }, [tabId]);

  return scheduleSymbols;
}
