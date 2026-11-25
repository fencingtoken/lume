import { useEffect, type MutableRefObject } from "react";
import { EditorView, lineNumbers } from "@codemirror/view";
import { codeTheme } from "../editor";
import type { EditorCompartments } from "../codeExtensions";

interface CompartmentSyncOptions {
  viewRef: MutableRefObject<EditorView | null>;
  compartmentsRef: MutableRefObject<EditorCompartments | null>;
  docVersion: number;
  lineNumbers: boolean;
  wordWrap: boolean;
  mode: "light" | "dark";
}

/** Applies line number, wrap and theme changes to the live editor. */
export function useEditorCompartmentSync({
  viewRef,
  compartmentsRef,
  docVersion,
  lineNumbers: showLineNumbers,
  wordWrap,
  mode,
}: CompartmentSyncOptions): void {
  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments || docVersion === 0) return;
    view.dispatch({
      effects: compartments.lineNumbers.reconfigure(showLineNumbers ? lineNumbers() : []),
    });
  }, [showLineNumbers, docVersion]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments || docVersion === 0) return;
    view.dispatch({
      effects: compartments.wrap.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap, docVersion]);

  useEffect(() => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments || docVersion === 0) return;
    view.dispatch({ effects: compartments.theme.reconfigure(codeTheme(mode === "dark")) });
  }, [mode, docVersion]);
}
