import type { MutableRefObject } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  closeHoverTooltips,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { bracketMatching, foldGutter } from "@codemirror/language";
import { defaultKeymap, historyKeymap } from "@codemirror/commands";
import type { TFn } from "@/i18n";
import { isMac } from "@/lib/platform";
import type {
  DefinitionLocation,
  DefinitionProvider,
} from "@/features/codeintel/provider/definitionProvider";
import { symbolCardExtension, type HoverLabels } from "@/features/codeintel/doc/hoverCard";
import { goBack, goForward } from "@/features/navigation/navigation";
import {
  codeDecorationFields,
  codeHighlightExtension,
  codeTheme,
  definitionHintExtension,
  multiCursorExtensions,
  symbolRangeAt,
} from "./editor";
import { editingHabits, searchHabits, wordHistory } from "./editorKeys";
import { changeMarksExtension } from "./changeMarks";
import { jumpScrollTracker } from "./jumpScroll";

export interface EditorCompartments {
  language: Compartment;
  theme: Compartment;
  lineNumbers: Compartment;
  wrap: Compartment;
}

export function createCompartments(): EditorCompartments {
  return {
    language: new Compartment(),
    theme: new Compartment(),
    lineNumbers: new Compartment(),
    wrap: new Compartment(),
  };
}

export interface SymbolCardOptions {
  path: string;
  providerRef: MutableRefObject<DefinitionProvider | null>;
  /** Opens the definition behind a hover card. */
  open: (location: DefinitionLocation, offset: number) => void;
  blocked: () => boolean;
  labels: () => HoverLabels;
}

/** Cmd / Ctrl + hover card, for languages whose provider describes symbols. */
export function codeSymbolCard(options: SymbolCardOptions): Extension {
  return symbolCardExtension({
    range: (current, pos) => {
      const range = symbolRangeAt(current.state, pos);
      return range ? { from: range.from, to: range.to } : null;
    },
    load: async (current, offset) => {
      const info = await options.providerRef.current?.hover?.({
        path: options.path,
        text: current.state.doc.toString(),
        offset,
      });
      if (!info) return null;
      const location = info.location;
      return {
        signature: info.signature,
        doc: info.doc,
        detail: location?.detail,
        approximate: info.approximate,
        onOpen: location
          ? () => options.open(location, offset)
          : undefined,
      };
    },
    blocked: options.blocked,
    labels: options.labels,
  });
}

export interface CodeEditorOptions {
  compartments: EditorCompartments;
  lineNumbers: boolean;
  wordWrap: boolean;
  dark: boolean;
  editable: boolean;
  ariaLabel: string;
  /** File path (comment fallbacks, find seeds). */
  path: string;
  /** Loaded text, for indentation detection. */
  text: string;
  /** Translator for the find panel. */
  t: TFn;
  /** Search panel opened/closed (toolbar state). */
  onFindPanelChange: (open: boolean) => void;
  symbolCard: Extension;
  /** Git blame gutter, card and loader (blame/controller.ts). */
  blame?: Extension;
  /** Live working-tree Git gutter vs HEAD. */
  gitGutter?: Extension;
  onDefinitionClick: (event: MouseEvent, view: EditorView) => boolean;
  onDocChanged: (text: string) => void;
  onSave: () => void;
  onGoToLine: () => void;
  onClosePanels: () => void;
  onFindReferences: () => boolean;
  /** Go to Implementation at the cursor; false when unsupported here. */
  onGoToImplementation: () => boolean;
}

/** Cmd (macOS) / Ctrl + Alt + B, by physical key. */
export function isImplementationKey(event: KeyboardEvent): boolean {
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return mod && event.altKey && !event.shiftKey && event.code === "KeyB";
}

/** Extensions of the code viewer's editor; the compartments start configured. */
export function codeEditorExtensions(options: CodeEditorOptions): Extension[] {
  const { compartments, editable } = options;
  return [
    // Blame first: its gutter (high precedence) sits left of the line numbers.
    options.blame ?? [],
    compartments.lineNumbers.of(options.lineNumbers ? lineNumbers() : []),
    // After line numbers so the change bar sits between numbers and text.
    options.gitGutter ?? [],
    changeMarksExtension(),
    jumpScrollTracker,
    compartments.wrap.of(options.wordWrap ? EditorView.lineWrapping : []),
    compartments.theme.of(codeTheme(options.dark)),
    compartments.language.of([]),
    ...(editable ? [wordHistory()] : []),
    multiCursorExtensions,
    // One find implementation for both editors (Cmd+F/E/G, Shift-Cmd-G,
    // Cmd+Alt+F replace, live 3/12 count, Escape on the current match).
    searchHabits({ t: options.t, useSelectionFind: true, onPanelChange: options.onFindPanelChange }),
    // Line keys, detected indent, comment fallback, auto-closing brackets.
    editingHabits({ path: options.path, text: options.text }),
    codeHighlightExtension,
    codeDecorationFields,
    definitionHintExtension,
    options.symbolCard,
    highlightActiveLine(),
    highlightActiveLineGutter(),
    drawSelection(),
    bracketMatching(),
    foldGutter(),
    EditorView.domEventHandlers({
      mousedown: (event, view) => {
        if (event.button !== 0 || !(isMac ? event.metaKey : event.ctrlKey)) return false;
        return options.onDefinitionClick(event, view);
      },
      // Cmd / Ctrl + Alt + B: Go to Implementation (JetBrains; VS Code's
      // Cmd+F12 is a macOS function key). Matched on event.code because
      // Option changes the typed character on macOS (⌥B is "∫"). Always
      // consumed, so Ctrl+Alt+B never reaches the Ctrl+B sidebar toggle.
      keydown: (event) => {
        if (!isImplementationKey(event)) return false;
        event.preventDefault();
        options.onGoToImplementation();
        return true;
      },
    }),
    editable
      ? EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          options.onDocChanged(update.state.doc.toString());
        })
      : [EditorState.readOnly.of(true), EditorView.editable.of(false)],
    EditorView.contentAttributes.of({
      "aria-label": options.ariaLabel,
      spellcheck: "false",
      autocorrect: "off",
      autocapitalize: "off",
      // A read-only editor has contenteditable=false, which is not focusable;
      // tabindex keeps Cmd+F (find, a non-modifying key) working there.
      ...(editable ? {} : { tabindex: "0" }),
    }),
    keymap.of([
      ...(editable
        ? [
            {
              key: "Mod-s",
              run: () => {
                options.onSave();
                return true;
              },
            },
          ]
        : []),
      // Cmd+G is Find Next (Xcode); Go to Line moves to Ctrl+G (VS Code's
      // macOS binding for it), so the two no longer fight over one chord.
      {
        key: "Ctrl-g",
        run: () => {
          options.onGoToLine();
          return true;
        },
      },
      {
        key: "Mod-Alt-g",
        run: () => {
          options.onGoToLine();
          return true;
        },
      },
      {
        key: "Escape",
        run: (target) => {
          target.dispatch({ effects: closeHoverTooltips });
          options.onClosePanels();
          return true;
        },
      },
      // Go Back / Go Forward (VS Code defaults) are bound here as well as
      // globally so the editing keymap (Alt-Left moves by syntax node)
      // cannot swallow them.
      {
        key: isMac ? "Ctrl--" : "Alt-ArrowLeft",
        run: () => {
          goBack();
          return true;
        },
      },
      {
        key: isMac ? "Ctrl-Shift--" : "Alt-ArrowRight",
        run: () => {
          goForward();
          return true;
        },
      },
      { key: "Shift-F12", run: () => options.onFindReferences() },
      // Standard macOS editing keys stay available in read-only viewers too:
      // movement and emacs keys keep working, while edit commands bail out on
      // a read-only state. History is undo/redo only, so it stays editable-only.
      ...(editable ? historyKeymap : []),
      ...defaultKeymap,
    ]),
  ];
}
