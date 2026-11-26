import { useEffect, type MutableRefObject } from "react";
import type { StateEffect } from "@codemirror/state";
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

interface EditorConfig {
  lineNumbers: boolean;
  wordWrap: boolean;
  mode: "light" | "dark";
}

/** What each live editor's compartments currently hold. */
const applied = new WeakMap<EditorView, EditorConfig>();

/**
 * Records the settings an editor was created with, so the sync below does not
 * reconfigure it to the same values right after mounting. Each reconfigure
 * rebuilt the editor's extensions and, for the theme, mounted a new style
 * module (a document-wide style recalculation) on every file open.
 */
export function recordEditorConfig(view: EditorView, config: EditorConfig): void {
  applied.set(view, { ...config });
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
    const current = applied.get(view);
    const effects: StateEffect<unknown>[] = [];
    if (current?.lineNumbers !== showLineNumbers) {
      effects.push(compartments.lineNumbers.reconfigure(showLineNumbers ? lineNumbers() : []));
    }
    if (current?.wordWrap !== wordWrap) {
      effects.push(compartments.wrap.reconfigure(wordWrap ? EditorView.lineWrapping : []));
    }
    if (current?.mode !== mode) {
      effects.push(compartments.theme.reconfigure(codeTheme(mode === "dark")));
    }
    applied.set(view, { lineNumbers: showLineNumbers, wordWrap, mode });
    if (effects.length > 0) view.dispatch({ effects });
  }, [showLineNumbers, wordWrap, mode, docVersion]);
}
