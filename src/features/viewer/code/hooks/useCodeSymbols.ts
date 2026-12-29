import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { EditorView } from "@codemirror/view";
import type { FileContent } from "@/types";
import { useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import { extractCodeSymbols, type CodeSymbol } from "@/features/codeintel/symbols";
import { tsOutlineSymbols } from "@/features/codeintel/ts/tsProvider";
import { isTsPath } from "@/features/codeintel/ts/tsResolve";
import { isJavaPath, javaOutlineSymbols } from "@/features/codeintel/java/javaProvider";
import { goOutlineSymbols, isGoPath } from "@/features/codeintel/provider/goNative";
import { isPyPath, pyOutlineSymbols } from "@/features/codeintel/python/pyNative";
import { isLezerOutlinePath, lezerCodeSymbols } from "@/features/codeintel/symbols/lezer";
import { activeSymbolForLine } from "@/features/outline/outlineTree";

interface CodeSymbolsOptions {
  path: string;
  tabId: string;
  status: "loading" | "ready" | "error";
  content: FileContent | null;
  docVersion: number;
  viewRef: MutableRefObject<EditorView | null>;
}

function currentEditorLine(view: EditorView): number {
  const scroller = view.scrollDOM;
  if (scroller.clientHeight > 0) {
    const probeY = scroller.scrollTop + Math.min(140, scroller.clientHeight * 0.25);
    const block = view.lineBlockAtHeight(probeY);
    const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
    const topLine = view.state.doc.lineAt(block.from).number;
    const bottomBlock = view.lineBlockAtHeight(scroller.scrollTop + scroller.clientHeight - 8);
    const bottomLine = view.state.doc.lineAt(bottomBlock.from).number;
    if (cursorLine >= topLine && cursorLine <= bottomLine) return cursorLine;
    return topLine;
  }
  return view.state.doc.lineAt(view.state.selection.main.head).number;
}

/**
 * Publishes the document's symbols to the outline on load and, debounced,
 * while editing, and keeps the active symbol aligned with cursor/scroll.
 */
export function useCodeSymbols({ path, tabId, status, content, docVersion, viewRef }: CodeSymbolsOptions) {
  const symbolTimerRef = useRef<number | null>(null);
  const outlineSeqRef = useRef(0);
  const symbolsRef = useRef<CodeSymbol[]>([]);

  const syncActiveSymbol = useCallback(() => {
    const view = viewRef.current;
    const syms = symbolsRef.current;
    if (!view || syms.length === 0) {
      useOutlineStore.getState().setActiveSymbolId(tabId, null);
      return;
    }
    const line = currentEditorLine(view);
    useOutlineStore.getState().setActiveSymbolId(tabId, activeSymbolForLine(syms, line));
  }, [tabId, viewRef]);

  const publishSymbols = useCallback(
    (text: string) => {
      const seq = ++outlineSeqRef.current;
      if (!path) {
        symbolsRef.current = [];
        useOutlineStore.getState().clearCodeSymbols(tabId);
        return;
      }
      // Native outlines override the instant fallback. Go/Python skip the
      // generic fallback up front (and never parse on the UI thread); if the
      // native call fails they fall back to it below. TS/Java keep their
      // instant generic outline while the scanner answers.
      const native = isJavaPath(path)
        ? javaOutlineSymbols(path, text)
        : isTsPath(path)
          ? tsOutlineSymbols(path, text)
          : isGoPath(path)
            ? goOutlineSymbols(path, text)
            : isPyPath(path)
              ? pyOutlineSymbols(path, text)
              : null;
      const nativeFirst = isGoPath(path) || isPyPath(path);
      const initial = native && nativeFirst ? [] : extractCodeSymbols(path, text);
      symbolsRef.current = initial;
      useOutlineStore.getState().setCodeSymbols(tabId, initial);
      syncActiveSymbol();
      if (isLezerOutlinePath(path)) {
        // The regex outline above stays until the language package has
        // loaded and the tree is parsed; null keeps it (load failure, or a
        // file too large to parse on the main thread).
        void lezerCodeSymbols(path, text, viewRef.current?.state).then((symbols) => {
          if (symbols && seq === outlineSeqRef.current) {
            symbolsRef.current = symbols;
            useOutlineStore.getState().setCodeSymbols(tabId, symbols);
            syncActiveSymbol();
          }
        });
        return;
      }
      if (!native) return;
      void native.then((symbols) => {
        if (seq !== outlineSeqRef.current) return;
        const next = symbols ?? (nativeFirst ? extractCodeSymbols(path, text) : null);
        if (next) {
          symbolsRef.current = next;
          useOutlineStore.getState().setCodeSymbols(tabId, next);
          syncActiveSymbol();
        }
      });
    },
    [path, tabId, syncActiveSymbol, viewRef],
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
  }, [status, content, docVersion, publishSymbols, viewRef]);

  // Follow scroll and cursor moves inside the CodeMirror view.
  useEffect(() => {
    const view = viewRef.current;
    if (status !== "ready" || !view) return;
    let frame = 0;
    const schedule = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        syncActiveSymbol();
      });
    };
    view.scrollDOM.addEventListener("scroll", schedule, { passive: true });
    view.dom.addEventListener("mouseup", schedule, { passive: true });
    view.dom.addEventListener("keyup", schedule, { passive: true });
    schedule();
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      view.scrollDOM.removeEventListener("scroll", schedule);
      view.dom.removeEventListener("mouseup", schedule);
      view.dom.removeEventListener("keyup", schedule);
    };
  }, [status, docVersion, viewRef, syncActiveSymbol]);

  useEffect(() => {
    return () => {
      if (symbolTimerRef.current !== null) window.clearTimeout(symbolTimerRef.current);
      outlineSeqRef.current += 1;
      useOutlineStore.getState().clearCodeSymbols(tabId);
    };
  }, [tabId]);

  return scheduleSymbols;
}
