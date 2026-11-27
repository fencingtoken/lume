import {
  EditorSelection,
  StateEffect,
  StateField,
  EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  crosshairCursor,
  keymap,
  rectangularSelection,
  type DecorationSet,
} from "@codemirror/view";
import { addCursorAbove, addCursorBelow } from "@codemirror/commands";
import {
  HighlightStyle,
  LanguageDescription,
  syntaxHighlighting,
  syntaxTree,
  type LanguageSupport,
} from "@codemirror/language";
import { SearchQuery, selectNextOccurrence } from "@codemirror/search";
import { getStyleTags, tags } from "@lezer/highlight";
import { guardedByComposition, selectAllOccurrences } from "./editorHabits";
import { languages } from "@codemirror/language-data";
import type { CodeFontId } from "@/types";
import { isMac } from "@/lib/platform";

/**
 * Font stacks for the three monospace choices exposed in settings.
 * "jetbrains" reuses the bundled variable font, the others prefer
 * platform-native faces so the reader feels at home on every mac.
 */
export const CODE_FONT_STACKS: Record<CodeFontId, string> = {
  jetbrains: "var(--font-mono)",
  "system-mono": 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  menlo: 'Menlo, "SF Mono", ui-monospace, Consolas, monospace',
};

export function codeFontStack(id: CodeFontId): string {
  return CODE_FONT_STACKS[id] ?? CODE_FONT_STACKS.jetbrains;
}

/**
 * Highlight style mapped to the --syn-* CSS variables so that syntax
 * colours follow all four themes (and light/dark) without rebuilding
 * the editor when the theme changes.
 */
export const codeHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.modifier,
      tags.self,
    ],
    color: "var(--syn-keyword)",
    fontWeight: "600",
  },
  {
    tag: [
      tags.string,
      tags.special(tags.string),
      tags.docString,
      tags.character,
      tags.regexp,
      tags.escape,
    ],
    color: "var(--syn-string)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--syn-comment)",
    fontStyle: "italic",
  },
  {
    tag: [
      tags.number,
      tags.integer,
      tags.float,
      tags.bool,
      tags.null,
      tags.atom,
      tags.unit,
      tags.constant(tags.name),
    ],
    color: "var(--syn-constant)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.macroName,
    ],
    color: "var(--syn-function)",
    fontWeight: "550",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.standard(tags.typeName),
      tags.definition(tags.typeName),
      tags.annotation,
    ],
    color: "var(--syn-type)",
    fontWeight: "500",
  },
  {
    tag: [
      tags.variableName,
      tags.propertyName,
      tags.definition(tags.variableName),
      tags.local(tags.variableName),
      tags.definition(tags.propertyName),
    ],
    color: "var(--syn-variable)",
  },
  {
    tag: [
      tags.operator,
      tags.compareOperator,
      tags.logicOperator,
      tags.arithmeticOperator,
      tags.bitwiseOperator,
      tags.derefOperator,
      tags.updateOperator,
    ],
    color: "var(--syn-operator)",
  },
  {
    tag: [
      tags.punctuation,
      tags.separator,
      tags.bracket,
      tags.squareBracket,
      tags.paren,
      tags.brace,
      tags.angleBracket,
    ],
    color: "var(--syn-punctuation)",
  },
  { tag: tags.tagName, color: "var(--syn-tag)" },
  { tag: tags.attributeName, color: "var(--syn-attribute)" },
  {
    tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6],
    color: "var(--syn-heading)",
    fontWeight: "600",
  },
  { tag: [tags.link, tags.url], color: "var(--syn-function)", textDecoration: "underline" },
  { tag: tags.invalid, color: "var(--syn-invalid)" },
  { tag: [tags.meta, tags.documentMeta, tags.processingInstruction], color: "var(--syn-comment)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.inserted, color: "var(--git-added)" },
  { tag: tags.deleted, color: "var(--git-deleted)" },
  { tag: tags.changed, color: "var(--git-modified)" },
]);

export const codeHighlightExtension = syntaxHighlighting(codeHighlightStyle);

/** One theme extension per mode, shared by every editor (see codeTheme). */
const codeThemes = new Map<boolean, Extension>();

/**
 * Chrome for the read-only editor. All colours are token variables so
 * switching theme never requires reconfiguring the editor.
 *
 * Cached per mode: EditorView.theme() creates a new style module with its own
 * generated class each call, so building it per editor inserted a new rule set
 * (a document-wide style recalculation) on every file open.
 */
export function codeTheme(dark: boolean): Extension {
  let theme = codeThemes.get(dark);
  if (!theme) {
    theme = buildCodeTheme(dark);
    codeThemes.set(dark, theme);
  }
  return theme;
}

function buildCodeTheme(dark: boolean): Extension {
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        backgroundColor: "var(--code-bg)",
        color: "var(--syn-variable)",
      },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": {
        fontFamily: "var(--code-font-family)",
        fontSize: "var(--code-font-size)",
        lineHeight: "1.65",
        overflow: "auto",
        overscrollBehavior: "contain",
      },
      ".cm-content": {
        caretColor: "var(--accent)",
        padding: "6px 0 32px",
      },
      ".cm-line": {
        padding: "0 28px 0 14px",
      },
      ".cm-gutters": {
        backgroundColor: "var(--code-gutter)",
        color: "var(--text-3)",
        border: "none",
        borderRight: "1px solid var(--border)",
        // Gutter metrics follow the code font so line numbers scale with the
        // "code font size" setting instead of drifting off the baseline.
        fontFamily: "var(--code-font-family)",
        fontSize: "var(--code-font-size)",
      },
      ".cm-gutterElement": {
        padding: "0 10px 0 16px",
      },
      ".cm-lineNumbers .cm-gutterElement": {
        minWidth: "46px",
      },
      ".cm-activeLine": {
        backgroundColor: "var(--code-active-line)",
      },
      ".cm-activeLineGutter": {
        backgroundColor: "transparent",
        color: "var(--text-2)",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--accent)",
        borderLeftWidth: "1.5px",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        {
          backgroundColor: "var(--selection)",
        },
      ".cm-selectionMatch": {
        backgroundColor: "var(--surface-3)",
      },
      ".cm-selectionMatch-main": {
        outline: "1px solid var(--border-strong)",
      },
      ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
        backgroundColor: "var(--accent-soft)",
        outline: "1px solid var(--border-strong)",
        color: "inherit",
      },
      ".cm-nonmatchingBracket": {
        color: "var(--syn-invalid)",
      },
      ".cm-foldGutter .cm-gutterElement": {
        color: "var(--text-3)",
        padding: "0 6px",
      },
      ".cm-foldGutter .cm-gutterElement:hover": {
        color: "var(--text)",
      },
      ".cm-foldPlaceholder": {
        backgroundColor: "var(--surface-2)",
        border: "1px solid var(--border)",
        color: "var(--text-3)",
        borderRadius: "var(--radius-xs)",
        margin: "0 6px",
        padding: "0 6px",
      },
      ".cm-tooltip": {
        backgroundColor: "var(--surface)",
        border: "1px solid var(--border)",
        color: "var(--text)",
        borderRadius: "var(--radius-sm)",
        boxShadow: "var(--shadow-2)",
      },
      ".cm-panels": {
        backgroundColor: "var(--surface)",
        color: "var(--text)",
      },
    },
    { dark },
  );
}

/**
 * Resolves a bundled language package for a filename via
 * @codemirror/language-data. Loaded dynamically so the viewer stays
 * light until a code file is actually opened.
 */
export async function loadLanguageForPath(path: string): Promise<LanguageSupport | null> {
  const filename = path.replace(/\\/g, "/").split("/").pop() ?? path;
  if (!filename) return null;
  const description = LanguageDescription.matchFilename(languages, filename);
  if (!description) return null;
  try {
    return await description.load();
  } catch {
    return null;
  }
}

export interface MatchRange {
  from: number;
  to: number;
}

export interface SearchMatchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
  /** Take the text as typed; false unquotes \\n, \\t and \\\\ (CodeMirror's default). */
  literal?: boolean;
}

export interface SearchMatches {
  matches: MatchRange[];
  valid: boolean;
  capped: boolean;
}

export const SEARCH_MATCH_CAP = 2000;

/**
 * Collects matches with CodeMirror's own search cursors, so literal
 * and regular expression searches both behave like the native panel.
 */
export function findMatches(
  state: EditorState,
  search: string,
  options: SearchMatchOptions,
): SearchMatches {
  if (!search) return { matches: [], valid: true, capped: false };
  const query = new SearchQuery({
    search,
    caseSensitive: options.caseSensitive,
    wholeWord: options.wholeWord,
    regexp: options.regexp,
    literal: options.literal ?? false,
  });
  if (!query.valid) return { matches: [], valid: false, capped: false };
  const matches: MatchRange[] = [];
  try {
    const cursor = query.getCursor(state);
    for (;;) {
      const next = cursor.next();
      if (next.done) break;
      matches.push({ from: next.value.from, to: next.value.to });
      if (matches.length >= SEARCH_MATCH_CAP) {
        return { matches, valid: true, capped: true };
      }
    }
  } catch {
    return { matches: [], valid: false, capped: false };
  }
  return { matches, valid: true, capped: false };
}

export const setSearchHighlights = StateEffect.define<DecorationSet>();

const searchHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setSearchHighlights)) next = effect.value;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export const setLineAnchor = StateEffect.define<DecorationSet>();

const lineAnchorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setLineAnchor)) next = effect.value;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export const codeDecorationFields = [searchHighlightField, lineAnchorField];

export function buildSearchDecorations(matches: MatchRange[], currentIndex: number): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (match.from === match.to) continue;
    ranges.push(
      Decoration.mark({
        class: index === currentIndex ? "code-find-match is-current" : "code-find-match",
      }).range(match.from, match.to),
    );
  }
  return Decoration.set(ranges, true);
}

export function buildLineAnchorDecorations(lineFrom: number): DecorationSet {
  return Decoration.set([Decoration.line({ class: "code-line-anchor" }).range(lineFrom)]);
}

export function clearSearchHighlights(view: EditorView): void {
  view.dispatch({ effects: setSearchHighlights.of(Decoration.none) });
}

export function clearLineAnchor(view: EditorView): void {
  view.dispatch({ effects: setLineAnchor.of(Decoration.none) });
}


// Highlight families that never name a symbol. Keywords are checked
// separately because `nil` / `None` carry the null keyword tag but still
// have a declaration (Go's builtin package).
const NON_SYMBOL_TAGS = [tags.comment, tags.string, tags.number, tags.regexp, tags.escape];

/**
 * The identifier under `pos` that navigation features may act on, or null for
 * keywords, comments, strings and numbers. Go import paths stay navigable
 * (they open the package). Without a parsed language every word qualifies.
 */
export function symbolRangeAt(
  state: EditorState,
  pos: number,
): { from: number; to: number; importPath?: boolean } | null {
  const word = state.wordAt(pos);
  if (!word) return null;
  const node = syntaxTree(state).resolveInner(word.from, 1);
  if (node.name === "String" && node.parent?.name === "ImportSpec") {
    return { from: word.from, to: word.to, importPath: true };
  }
  const text = state.sliceDoc(word.from, word.to);
  // Grammars name keyword tokens after their text; some (Go's `default`)
  // carry no highlight tag at all.
  if (node.name === text && /^[a-z]+$/.test(text)) return null;
  const style = getStyleTags(node);
  for (const tag of style?.tags ?? []) {
    if (tag.set.includes(tags.keyword) && !tag.set.includes(tags.null)) return null;
    if (NON_SYMBOL_TAGS.some((base) => tag.set.includes(base))) return null;
  }
  return word;
}

/** Mark the identifier under the pointer while Cmd (macOS) / Ctrl is held. */
const definitionHintRanges = new WeakMap<EditorView, [number, number]>();
const lastPointer = new WeakMap<EditorView, { x: number; y: number }>();
const setDefinitionHint = StateEffect.define<DecorationSet>();
const definitionHintField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setDefinitionHint)) next = effect.value;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function clearDefinitionHint(view: EditorView): void {
  if (!definitionHintRanges.has(view)) return;
  definitionHintRanges.delete(view);
  view.dispatch({ effects: setDefinitionHint.of(Decoration.none) });
}

function updateDefinitionHint(
  view: EditorView,
  point: { x: number; y: number },
  pressed: boolean,
): void {
  if (!pressed) {
    clearDefinitionHint(view);
    return;
  }
  const pos = view.posAtCoords(point);
  const word = pos == null ? null : symbolRangeAt(view.state, pos);
  if (!word) {
    clearDefinitionHint(view);
    return;
  }
  const current = definitionHintRanges.get(view);
  if (current && current[0] === word.from && current[1] === word.to) return;
  definitionHintRanges.set(view, [word.from, word.to]);
  view.dispatch({
    effects: setDefinitionHint.of(
      Decoration.set([
        Decoration.mark({ class: "code-definition-target" }).range(word.from, word.to),
      ]),
    ),
  });
}

export const definitionHintExtension = [
  definitionHintField,
  EditorView.domEventHandlers({
    mousemove(event, view) {
      lastPointer.set(view, { x: event.clientX, y: event.clientY });
      updateDefinitionHint(view, event, isMac ? event.metaKey : event.ctrlKey);
      return false;
    },
    keydown(_event, view) {
      const point = lastPointer.get(view);
      if (point) updateDefinitionHint(view, point, isMac ? _event.metaKey : _event.ctrlKey);
      return false;
    },
    keyup(event, view) {
      if (event.key === "Meta" || event.key === "Control") clearDefinitionHint(view);
      return false;
    },
    mouseleave(_event, view) {
      clearDefinitionHint(view);
      return false;
    },
    blur(_event, view) {
      clearDefinitionHint(view);
      return false;
    },
  }),
];

/** Split a non-empty selection into one cursor per selected line. */
const splitSelectionIntoLines = (view: EditorView): boolean => {
  const selection = view.state.selection;
  if (selection.ranges.every((range) => range.empty)) return false;
  const cursors = [];
  for (const range of selection.ranges) {
    if (range.empty) continue;
    const from = view.state.doc.lineAt(range.from);
    const toLine = view.state.doc.lineAt(range.to);
    for (let number = from.number; number <= toLine.number; number += 1) {
      cursors.push(EditorSelection.cursor(view.state.doc.line(number).to));
    }
  }
  if (cursors.length <= 1) return false;
  view.dispatch({ selection: EditorSelection.create(cursors) });
  return true;
};

export const multiCursorExtensions = [
  EditorState.allowMultipleSelections.of(true),
  // Cmd+Click is reserved for go-to-definition; Alt+Click is the
  // Sublime/VS Code-style add-cursor gesture.
  EditorView.clickAddsSelectionRange.of((event) => event.altKey),
  // Alt+drag: column (box) selection, with a crosshair while Alt is held.
  rectangularSelection(),
  crosshairCursor(),
  keymap.of([
    {
      key: "Mod-d",
      run: guardedByComposition((view) =>
        selectNextOccurrence({ state: view.state, dispatch: view.dispatch.bind(view) }),
      ),
    },
    // VS Code: Shift+Cmd+L selects every occurrence; Shift+Alt+I puts a
    // cursor at the end of each selected line.
    { key: "Mod-Shift-l", run: guardedByComposition(selectAllOccurrences), preventDefault: true },
    { key: "Shift-Alt-i", run: guardedByComposition(splitSelectionIntoLines) },
    { key: "Mod-Alt-Up", run: guardedByComposition(addCursorAbove) },
    { key: "Mod-Alt-Down", run: guardedByComposition(addCursorBelow) },
  ]),
];
/** Parses a line number from a location hash such as #L42 or #L42-L50. */
export function lineFromHash(hash: string): number | null {
  const match = /^#L(\d+)(?:-L?\d+)?$/i.exec(hash.trim());
  if (!match) return null;
  const line = Number.parseInt(match[1], 10);
  return Number.isFinite(line) && line > 0 ? line : null;
}

/** Resolves a 1-based line number to a clamped document line. */
export function clampLine(state: EditorState, lineNumber: number): number {
  const total = state.doc.lines;
  return Math.min(Math.max(1, lineNumber), total);
}
