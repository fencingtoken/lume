import { useEffect, useRef } from "react";
import { Compartment, EditorState, type Extension, type StateEffect } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { bracketMatching, foldGutter } from "@codemirror/language";
import { defaultKeymap, historyKeymap, redo, undo } from "@codemirror/commands";

import {
  codeHighlightExtension,
  codeTheme,
  multiCursorExtensions,
  loadLanguageForPath,
} from "@/features/viewer/code/editor";
import { editingHabits, searchHabits, wordHistory } from "@/features/viewer/code/editorKeys";
import { htmlCommentFallback } from "@/features/viewer/code/editorHabits";
import { changeMarksExtension, setChangeMarks } from "@/features/viewer/code/changeMarks";
import type { LineHunk } from "@/features/viewer/code/changeDiff";
import { useT } from "@/i18n";
import { scrollEditorToLine } from "./scrollSync";

export interface MarkdownEditorProps {
  filePath: string;
  initialText: string;
  dark: boolean;
  lineNumbers: boolean;
  wordWrap: boolean;
  /** False keeps the document read-only (text editing disabled in settings). */
  editable?: boolean;
  /**
   * Extension slot for the Markdown editing features (live preview, editing
   * keymaps, image paste/drop). Reconfigured in place when it changes, so the
   * caller must memoize it; the editor is not remounted.
   */
  extensions?: Extension;
  /** Markdown language (GFM + math); null loads the language by file path. */
  language?: Extension | null;
  onChange: (text: string) => void;
  onSave: () => void;
  onViewReady?: (view: EditorView | null) => void;
  /** Source line (may be fractional) to put at the top on mount (preview -> edit). */
  initialLine?: number;
  /** External reload: the old scroll anchor and the changed lines to mark. */
  reload?: { hunks: LineHunk[] | null; scroll: StateEffect<unknown> | null } | null;
  /** Latest scroll snapshot, so a later reload can keep the reader's line. */
  onScrollSnapshot?: (snapshot: StateEffect<unknown>) => void;
  /** Focus the editor on mount (false in Split when the preview keeps focus). */
  autoFocus?: boolean;
}

interface Compartments {
  theme: Compartment;
  wrap: Compartment;
  lineNumbers: Compartment;
  language: Compartment;
  editable: Compartment;
  features: Compartment;
}

function editableExtension(editable: boolean): Extension {
  return editable ? [] : [EditorState.readOnly.of(true), EditorView.editable.of(false)];
}

/**
 * Editable CodeMirror source for Markdown. The viewer owns saving; this is only
 * the document surface, so it stays small and reuses the code viewer's theme,
 * highlight style and language loader. Markdown features plug in through the
 * `extensions` slot.
 */
export function MarkdownEditor({
  filePath,
  initialText,
  dark,
  lineNumbers: showLineNumbers,
  wordWrap,
  editable = true,
  extensions,
  language = null,
  onChange,
  onSave,
  onViewReady,
  initialLine,
  reload,
  onScrollSnapshot,
  autoFocus = true,
}: MarkdownEditorProps) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<Compartments | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onViewReadyRef = useRef(onViewReady);
  onViewReadyRef.current = onViewReady;
  const onScrollSnapshotRef = useRef(onScrollSnapshot);
  onScrollSnapshotRef.current = onScrollSnapshot;
  const languageRef = useRef(language);
  languageRef.current = language;
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const compartments: Compartments = {
      theme: new Compartment(),
      wrap: new Compartment(),
      lineNumbers: new Compartment(),
      language: new Compartment(),
      editable: new Compartment(),
      features: new Compartment(),
    };
    compartmentsRef.current = compartments;
    const state = EditorState.create({
      doc: initialText,
      extensions: [
        compartments.lineNumbers.of(showLineNumbers ? lineNumbers() : []),
        changeMarksExtension(),
        compartments.wrap.of(wordWrap ? EditorView.lineWrapping : []),
        compartments.theme.of(codeTheme(dark)),
        compartments.language.of(language ?? []),
        compartments.editable.of(editableExtension(editable)),
        // Feature keymaps (lists, tables, formatting) come before the defaults.
        compartments.features.of(extensions ?? []),
        multiCursorExtensions,
        // Same find/line/input habits as the code viewer. Markdown keeps its
        // Cmd+B/I/E/K formatting keys (feature slot, higher precedence), so
        // Cmd+E stays inline code here instead of Use Selection for Find.
        searchHabits({ t, useSelectionFind: false }),
        editingHabits({ path: filePath, text: initialText }),
        htmlCommentFallback(),
        wordHistory(),
        codeHighlightExtension,
        highlightActiveLine(),
        highlightActiveLineGutter(),
        drawSelection(),
        bracketMatching(),
        foldGutter(),
        EditorView.contentAttributes.of({
          "aria-label": filePath.split("/").pop() ?? filePath,
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
          // Read-only Markdown keeps find (Cmd+F) reachable.
          ...(editable ? {} : { tabindex: "0" }),
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChangeRef.current(update.state.doc.toString());
        }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
      ],
    });
    const reloadScroll = reload?.scroll ?? undefined;
    const view = new EditorView({ state, parent: host, scrollTo: reloadScroll });
    viewRef.current = view;
    onViewReadyRef.current?.(view);
    if (reload?.hunks && reload.hunks.length > 0) view.dispatch({ effects: setChangeMarks.of(reload.hunks) });
    let snapshotFrame = 0;
    const onEditorScroll = () => {
      if (snapshotFrame !== 0) return;
      snapshotFrame = window.requestAnimationFrame(() => {
        snapshotFrame = 0;
        if (view.scrollDOM.clientHeight > 0) onScrollSnapshotRef.current?.(view.scrollSnapshot());
      });
    };
    view.scrollDOM.addEventListener("scroll", onEditorScroll, { passive: true });
    let initialFrame = 0;
    if (!reloadScroll && initialLine && initialLine > 1) {
      // A fractional line (from the preview's top edge) is put at the very top,
      // so the reader sees the same text after the switch.
      const line = view.state.doc.line(
        Math.min(view.state.doc.lines, Math.max(1, Math.trunc(initialLine))),
      );
      view.dispatch({ selection: { anchor: line.from } });
      scrollEditorToLine(view, initialLine);
      initialFrame = window.requestAnimationFrame(() => {
        initialFrame = 0;
        if (viewRef.current === view) scrollEditorToLine(view, initialLine);
      });
    }
    if (autoFocus) view.focus();
    if (!language) {
      void loadLanguageForPath(filePath).then((loaded) => {
        if (loaded && viewRef.current === view && !languageRef.current) {
          view.dispatch({ effects: compartments.language.reconfigure(loaded) });
        }
      });
    }
    return () => {
      if (snapshotFrame !== 0) window.cancelAnimationFrame(snapshotFrame);
      if (initialFrame !== 0) window.cancelAnimationFrame(initialFrame);
      view.scrollDOM.removeEventListener("scroll", onEditorScroll);
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
      compartmentsRef.current = null;
      onViewReadyRef.current?.(null);
    };
    // The editor is created once per mount; theme/options reconfigure below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath]);

  const reconfigure = (pick: (c: Compartments) => Compartment, value: Extension) => {
    const view = viewRef.current;
    const compartments = compartmentsRef.current;
    if (!view || !compartments) return;
    view.dispatch({ effects: pick(compartments).reconfigure(value) });
  };

  useEffect(() => reconfigure((c) => c.theme, codeTheme(dark)), [dark]);
  useEffect(
    () => reconfigure((c) => c.lineNumbers, showLineNumbers ? lineNumbers() : []),
    [showLineNumbers],
  );
  useEffect(() => reconfigure((c) => c.wrap, wordWrap ? EditorView.lineWrapping : []), [wordWrap]);
  useEffect(() => reconfigure((c) => c.editable, editableExtension(editable)), [editable]);
  useEffect(() => reconfigure((c) => c.features, extensions ?? []), [extensions]);
  useEffect(() => {
    if (language) reconfigure((c) => c.language, language);
  }, [language]);

  useEffect(() => {
    const handler = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command !== "undo" && command !== "redo") return;
      const view = viewRef.current;
      if (!view || !hostRef.current?.contains(document.activeElement)) return;
      (command === "undo" ? undo : redo)(view);
    };
    window.addEventListener("lume:editor-command", handler);
    return () => window.removeEventListener("lume:editor-command", handler);
  }, []);

  return <div className="md-source-editor" ref={hostRef} />;
}
