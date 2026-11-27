import {
  EditorSelection,
  EditorState,
  RangeSet,
  Prec,
  RangeValue,
  StateEffect,
  StateField,
  countColumn,
  type Extension,
  type SelectionRange,
  type StateCommand,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, type Command } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import { indentLess, indentMore } from "@codemirror/commands";
import { SearchCursor, SearchQuery, getSearchQuery, searchPanelOpen, setSearchQuery } from "@codemirror/search";

/*
 * macOS text-editor habits shared by the code editor and both Markdown edit
 * styles (VS Code / Sublime Text / Xcode / TextEdit conventions). Pure state
 * helpers live here so they can be unit tested without a DOM.
 */

/* ------------------------------------------------------------------ */
/* Find seed                                                           */
/* ------------------------------------------------------------------ */

/** Longest selection that seeds the find field (VS Code uses a similar cap). */
export const FIND_SEED_MAX = 160;
const WORD_SEED_MAX = 64;
// Han, kana and Hangul: CodeMirror's wordAt treats a whole CJK run as one
// "word", which would seed a sentence, so CJK words never seed.
const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\u3040-\u30FF\uFF00-\uFFEF]/;

/**
 * Text that Cmd+F / Cmd+E put into the find field, or null to keep the last
 * query: a one-line selection of at most FIND_SEED_MAX characters, else (empty
 * selection) the non-CJK word at the cursor. Multi-line selections keep it.
 */
export function findSeed(state: EditorState): string | null {
  const main = state.selection.main;
  if (!main.empty) {
    const text = state.sliceDoc(main.from, main.to);
    if (text.includes("\n") || text.length > FIND_SEED_MAX) return null;
    return text;
  }
  const word = state.wordAt(main.head);
  if (!word) return null;
  const text = state.sliceDoc(word.from, word.to);
  if (CJK.test(text) || text.length > WORD_SEED_MAX) return null;
  return text;
}

const REGEXP_SPECIAL = /[\\^$.*+?()[\]{}|/]/g;

/**
 * The editor's current query with a new search string. Options carry over; in
 * regular expression mode the seeded text is escaped so it matches literally.
 */
export function queryWithSearch(state: EditorState, text: string): SearchQuery {
  const spec = getSearchQuery(state);
  return new SearchQuery({
    search: spec.regexp ? text.replace(REGEXP_SPECIAL, "\\$&") : text,
    caseSensitive: spec.caseSensitive,
    wholeWord: spec.wholeWord,
    regexp: spec.regexp,
    replace: spec.replace,
    literal: true,
  });
}

/** First non-empty match at or after pos, wrapping to the document start. */
export function matchFrom(state: EditorState, query: SearchQuery, pos: number): { from: number; to: number } | null {
  if (!query.valid) return null;
  const scan = (from: number, to?: number) => {
    try {
      const cursor = query.getCursor(state, from, to);
      for (let next = cursor.next(); !next.done; next = cursor.next()) {
        if (next.value.to > next.value.from) return { from: next.value.from, to: next.value.to };
      }
    } catch {
      // An invalid pattern mid-typing finds nothing.
    }
    return null;
  };
  return scan(pos) ?? (pos > 0 ? scan(0, pos) : null);
}

/** User event of a setSearchQuery dispatch that must not move the selection. */
const keepSelectionEvent = "select.search.keep";

/**
 * Incremental find (VS Code, Xcode): a new query selects the match at or after
 * the selection start, so Escape leaves the cursor on the current match and
 * Cmd+G continues from it. Opening the CodeMirror panel (which seeds its own
 * query) and dispatches annotated with keepSelectionEvent leave it alone.
 */
export const selectionFollowsQuery = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || tr.selection || tr.isUserEvent(keepSelectionEvent)) return tr;
  let query: SearchQuery | null = null;
  for (const effect of tr.effects) if (effect.is(setSearchQuery)) query = effect.value;
  if (!query || !query.valid) return tr;
  if (query.eq(getSearchQuery(tr.startState))) return tr;
  if (!searchPanelOpen(tr.startState) && searchPanelOpen(tr.state)) return tr;
  const match = matchFrom(tr.startState, query, tr.startState.selection.main.from);
  if (!match) return tr;
  return [
    tr,
    {
      selection: EditorSelection.single(match.from, match.to),
      effects: EditorView.scrollIntoView(match.from, { y: "center" }),
      userEvent: "select.search",
      sequential: true,
    },
  ];
});

/** A setSearchQuery dispatch that does not move the selection. */
export function setQueryKeepingSelection(query: SearchQuery): TransactionSpec {
  return { effects: setSearchQuery.of(query), userEvent: keepSelectionEvent };
}

/** Cmd+E (macOS "Use Selection for Find"): seed the query, keep the panel as is. */
export const useSelectionForFind: Command = (view) => {
  const seed = findSeed(view.state);
  if (seed === null) return true;
  view.dispatch({ effects: setSearchQuery.of(queryWithSearch(view.state, seed)) });
  return true;
};

/**
 * Cmd+G / Shift+Cmd+G with the find field closed: without a query yet, the
 * selection (or the word at the cursor) becomes the query first. False when
 * there is nothing to search for.
 */
export function findAgain(view: EditorView, step: Command): boolean {
  if (!getSearchQuery(view.state).valid) {
    const seed = findSeed(view.state);
    if (seed === null) return false;
    view.dispatch({ effects: setSearchQuery.of(queryWithSearch(view.state, seed)) });
  }
  return step(view);
}

/* ------------------------------------------------------------------ */
/* Selection                                                           */
/* ------------------------------------------------------------------ */

const OCCURRENCE_CAP = 1000;

/**
 * Shift+Cmd+L (VS Code "Select All Occurrences"): every occurrence of the main
 * selection, or of the word at the cursor (whole word, case-sensitive). Always
 * handled so the key never reaches the global Cmd+L binding.
 */
export const selectAllOccurrences: StateCommand = ({ state, dispatch }) => {
  let { from, to } = state.selection.main;
  const wordMode = from === to;
  if (wordMode) {
    const word = state.wordAt(from);
    if (!word) return true;
    ({ from, to } = word);
  }
  const text = state.sliceDoc(from, to);
  const categorize = state.charCategorizer(from);
  const isWord = (pos: number) => pos >= 0 && pos < state.doc.length && categorize(state.sliceDoc(pos, pos + 1)) === 0;
  const ranges: SelectionRange[] = [];
  let main = 0;
  for (const cursor = new SearchCursor(state.doc, text); !cursor.next().done; ) {
    const match = cursor.value;
    if (wordMode && (isWord(match.from - 1) || isWord(match.to))) continue;
    if (ranges.length >= OCCURRENCE_CAP) return true;
    if (match.from === from) main = ranges.length;
    ranges.push(EditorSelection.range(match.from, match.to));
  }
  if (ranges.length === 0) return true;
  dispatch(state.update({ selection: EditorSelection.create(ranges, main), userEvent: "select.search.matches" }));
  return true;
};

/* ------------------------------------------------------------------ */
/* Lines and indentation                                               */
/* ------------------------------------------------------------------ */

/** Shift+Cmd+Enter (VS Code / Xcode): open a line above, keeping its indent. */
export const insertBlankLineAbove: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const seen = new Set<number>();
  const changes = state.changeByRange((range) => {
    const line = state.doc.lineAt(range.head);
    const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
    if (seen.has(line.number)) return { range: EditorSelection.cursor(line.from + indent.length) };
    seen.add(line.number);
    return {
      changes: { from: line.from, insert: indent + state.lineBreak },
      range: EditorSelection.cursor(line.from + indent.length),
    };
  });
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
};

/**
 * Tab: indent the selected lines (VS Code, Xcode), or insert one indent unit at
 * a bare cursor, padded to the next tab stop when indenting with spaces.
 */
export const indentOrInsertTab: StateCommand = (target) => {
  const { state, dispatch } = target;
  if (state.readOnly) return false;
  if (state.selection.ranges.some((range) => !range.empty)) return indentMore(target);
  const unit = state.facet(indentUnit);
  const changes = state.changeByRange((range) => {
    let insert = unit;
    if (unit !== "\t") {
      const line = state.doc.lineAt(range.head);
      const column = countColumn(line.text.slice(0, range.head - line.from), state.tabSize);
      insert = " ".repeat(unit.length - (column % unit.length));
    }
    return { changes: { from: range.head, insert }, range: EditorSelection.cursor(range.head + insert.length) };
  });
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input.indent" }));
  return true;
};

export const outdentSelection: StateCommand = (target) => !target.state.readOnly && indentLess(target);

/**
 * Cmd+Left with the macOS "smart home" behaviour (VS Code, Xcode): the first
 * press goes to the first non-whitespace column, the next press to column 0
 * (and back). CodeMirror's default boundary command always jumps to column 0,
 * which loses the indent target macOS editors put there first.
 */
export const lineStartSmart: StateCommand = ({ state, dispatch }) => {
  if (!state.selection.ranges.some((range) => !range.empty) && state.selection.ranges.every((range) => {
    const line = state.doc.lineAt(range.head);
    const indent = /^[ \t]*/.exec(line.text)?.[0].length ?? 0;
    return range.head === line.from + indent;
  })) {
    // Already at the first non-blank on every cursor: the toggle's second stop.
    const ranges = state.selection.ranges.map((range) => EditorSelection.cursor(state.doc.lineAt(range.head).from));
    dispatch(state.update({ selection: EditorSelection.create(ranges, state.selection.mainIndex) }));
    return true;
  }
  const ranges = state.selection.ranges.map((range) => {
    const line = state.doc.lineAt(range.head);
    const indent = /^[ \t]*/.exec(line.text)?.[0].length ?? 0;
    if (range.empty) return EditorSelection.cursor(line.from + indent);
    // A real selection collapses to where the line's text starts.
    return EditorSelection.cursor(line.from + indent);
  });
  dispatch(state.update({ selection: EditorSelection.create(ranges, state.selection.mainIndex) }));
  return true;
};

export interface DetectedIndent {
  /** The indent unit: "\t" or a run of spaces. */
  unit: string;
  tabs: boolean;
}

const INDENT_SCAN_LINES = 2000;

/**
 * Tabs or spaces, and how many, from the file itself (like VS Code's
 * detectIndentation): the most common increase in leading spaces between
 * neighbouring lines. One-space steps (JSDoc " *" lines) are ignored.
 */
export function detectIndent(text: string, fallback = "  "): DetectedIndent {
  const lines = text.split("\n", INDENT_SCAN_LINES);
  let tabLines = 0;
  let spaceLines = 0;
  const steps = new Map<number, number>();
  let previous = 0;
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
    if (lead.startsWith("\t")) {
      tabLines += 1;
      previous = 0;
      continue;
    }
    const width = lead.length;
    if (width > 1) spaceLines += 1;
    const step = width - previous;
    if (step >= 2 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    previous = width;
  }
  if (tabLines > spaceLines && tabLines > 0) return { unit: "\t", tabs: true };
  let best = 0;
  let bestCount = 0;
  for (const [step, count] of steps) {
    if (count > bestCount || (count === bestCount && step < best)) {
      best = step;
      bestCount = count;
    }
  }
  return best ? { unit: " ".repeat(best), tabs: false } : { unit: fallback, tabs: fallback === "\t" };
}

/** Indent unit extension for a document, from detectIndent. */
export function indentationFor(text: string): Extension {
  return indentUnit.of(detectIndent(text).unit);
}

/* ------------------------------------------------------------------ */
/* Comments                                                            */
/* ------------------------------------------------------------------ */

export interface CommentTokens {
  line?: string;
  block?: { open: string; close: string };
}

const HASH: CommentTokens = { line: "#" };
const SLASH: CommentTokens = { line: "//", block: { open: "/*", close: "*/" } };
const HTML: CommentTokens = { block: { open: "<!--", close: "-->" } };

// Files whose bundled language has no comment tokens (or no language at all).
const COMMENT_BY_EXTENSION: Record<string, CommentTokens> = {
  env: HASH,
  conf: HASH,
  cfg: HASH,
  properties: HASH,
  cmake: HASH,
  mk: HASH,
  tf: HASH,
  hcl: HASH,
  gitignore: HASH,
  gitattributes: HASH,
  dockerignore: HASH,
  npmignore: HASH,
  editorconfig: HASH,
  ini: { line: ";" },
  proto: SLASH,
  jsonc: SLASH,
  json5: SLASH,
  vue: HTML,
  svelte: HTML,
  xml: HTML,
  svg: HTML,
  f: { line: "!" },
  f90: { line: "!" },
  f95: { line: "!" },
  vbs: { line: "'" },
};
const COMMENT_BY_NAME: Record<string, CommentTokens> = {
  makefile: HASH,
  gnumakefile: HASH,
  dockerfile: HASH,
  "cmakelists.txt": HASH,
  ".env": HASH,
  ".gitignore": HASH,
  ".npmrc": HASH,
  ".gitconfig": HASH,
  ".zshrc": HASH,
  ".bashrc": HASH,
};

/** Fallback comment tokens for a file path, or null. */
export function commentTokensForPath(path: string): CommentTokens | null {
  const name = (path.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase();
  if (COMMENT_BY_NAME[name]) return COMMENT_BY_NAME[name];
  if (name.startsWith(".env.")) return HASH;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return COMMENT_BY_EXTENSION[name.slice(dot + 1)] ?? null;
}

/**
 * Comment tokens for Cmd+/ when the file's language defines none. Provided
 * after the language's own data, so a language token always wins.
 */
export function commentFallback(path: string): Extension {
  const tokens = commentTokensForPath(path);
  return tokens ? EditorState.languageData.of(() => [{ commentTokens: tokens }]) : [];
}

/* ------------------------------------------------------------------ */
/* Undo grouping                                                       */
/* ------------------------------------------------------------------ */

/**
 * Undo by word (VS Code, TextEdit): typing joins the previous undo step unless
 * it starts a new word after whitespace; other adjacent edits join as usual.
 */
export function joinTyping(tr: Transaction, adjacent: boolean): boolean {
  if (!adjacent) return false;
  if (!tr.isUserEvent("input.type")) return true;
  let startsWord = false;
  tr.changes.iterChanges((fromA, _toA, _fromB, _toB, inserted) => {
    const text = inserted.toString();
    if (!text || /^\s/.test(text)) return;
    const before = fromA > 0 ? tr.startState.sliceDoc(fromA - 1, fromA) : "";
    if (/\s/.test(before)) startsWord = true;
  });
  return !startsWord;
}

/* ------------------------------------------------------------------ */
/* Auto-closing brackets and quotes                                    */
/* ------------------------------------------------------------------ */

interface BracketConfig {
  brackets?: string[];
  before?: string;
  stringPrefixes?: string[];
}

const DEFAULT_BRACKETS = ["(", "[", "{", "'", '"'];
const DEFAULT_BEFORE = ")]}:;>";
const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "'": "'", '"': '"', "`": "`" };

class ClosedBracket extends RangeValue {}
const closedBracket = new ClosedBracket();
closedBracket.startSide = 1;
closedBracket.endSide = -1;

const addClosedBracket = StateEffect.define<number>({ map: (pos, mapping) => mapping.mapPos(pos) });

/** Closing characters this extension inserted, so typing them steps over. */
const closedBrackets = StateField.define<RangeSet<ClosedBracket>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    let next = value.map(tr.changes);
    if (tr.selection) {
      const line = tr.state.doc.lineAt(tr.selection.main.head);
      next = next.update({ filter: (from) => from >= line.from && from <= line.to });
    }
    for (const effect of tr.effects) {
      if (effect.is(addClosedBracket)) next = next.update({ add: [closedBracket.range(effect.value, effect.value + 1)] });
    }
    return next;
  },
});

function bracketConfig(state: EditorState, pos: number): Required<BracketConfig> {
  const data = state.languageDataAt<BracketConfig>("closeBrackets", pos)[0] ?? {};
  return {
    brackets: (data.brackets ?? DEFAULT_BRACKETS).filter((bracket) => bracket.length === 1 && PAIRS[bracket]),
    before: data.before ?? DEFAULT_BEFORE,
    stringPrefixes: data.stringPrefixes ?? [],
  };
}

function closedAt(state: EditorState, pos: number): boolean {
  let found = false;
  state.field(closedBrackets, false)?.between(0, state.doc.length, (from) => {
    if (from === pos) found = true;
  });
  return found;
}

const charAt = (state: EditorState, pos: number) => state.sliceDoc(pos, pos + 1);

function wraps(state: EditorState, open: string, close: string): Transaction {
  return state.update(
    state.changeByRange((range) => ({
      changes: [
        { from: range.from, insert: open },
        { from: range.to, insert: close },
      ],
      range: EditorSelection.range(range.anchor + open.length, range.head + open.length),
    })),
    { scrollIntoView: true, userEvent: "input.type" },
  );
}

/**
 * The transaction for typing ch with auto-closing, or null to let the
 * keystroke through: wraps a selection, steps over an auto-inserted closing
 * character, or inserts the pair before whitespace / a closing character.
 */
export function bracketInput(state: EditorState, ch: string): Transaction | null {
  const ranges = state.selection.ranges;
  const config = bracketConfig(state, state.selection.main.head);
  const isClose = Object.entries(PAIRS).some(([open, close]) => close === ch && config.brackets.includes(open));
  if (isClose && ranges.every((range) => range.empty && charAt(state, range.head) === ch && closedAt(state, range.head))) {
    return state.update({
      selection: EditorSelection.create(ranges.map((range) => EditorSelection.cursor(range.head + 1)), state.selection.mainIndex),
      scrollIntoView: true,
      userEvent: "input.type",
    });
  }
  if (!config.brackets.includes(ch)) return null;
  const close = PAIRS[ch];
  if (ranges.some((range) => !range.empty)) return wraps(state, ch, close);
  const categorize = state.charCategorizer(state.selection.main.head);
  const isWord = (text: string) => text !== "" && categorize(text) === 0;
  for (const range of ranges) {
    const next = charAt(state, range.head);
    if (next && !/\s/.test(next) && !config.before.includes(next)) return null;
    if (ch === close) {
      const before = state.sliceDoc(Math.max(0, range.head - 1), range.head);
      if (isWord(before)) {
        const line = state.doc.lineAt(range.head);
        const word = /[\p{L}\p{N}_]*$/u.exec(line.text.slice(0, range.head - line.from))?.[0] ?? "";
        if (!config.stringPrefixes.includes(word)) return null;
      }
      if (before === ch) return null;
    }
  }
  return state.update(
    state.changeByRange((range) => ({
      changes: { from: range.head, insert: ch + close },
      range: EditorSelection.cursor(range.head + 1),
      effects: addClosedBracket.of(range.head + 1),
    })),
    { scrollIntoView: true, userEvent: "input.type" },
  );
}

/** Backspace between an empty pair deletes both characters. */
export const deleteBracketPair: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const config = bracketConfig(state, state.selection.main.head);
  let handled = true;
  const changes = state.changeByRange((range) => {
    if (range.empty && range.head > 0) {
      const before = state.sliceDoc(range.head - 1, range.head);
      if (config.brackets.includes(before) && charAt(state, range.head) === PAIRS[before]) {
        return {
          changes: { from: range.head - 1, to: range.head + 1 },
          range: EditorSelection.cursor(range.head - 1),
        };
      }
    }
    handled = false;
    return { range };
  });
  if (!handled) return false;
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "delete.backward" }));
  return true;
};

/* ------------------------------------------------------------------ */
/* IME composition guard                                               */
/* ------------------------------------------------------------------ */

export const setComposing = StateEffect.define<boolean>();

/** True from compositionstart until compositionend (or a blur). */
const composingField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setComposing)) return effect.value;
    return value;
  },
});

/**
 * Remembers that an input method is composing, so custom shortcuts can bail out
 * even before the first composition change lands (CodeMirror's own guard only
 * kicks in once composing > 0). The field also resets on blur, because a lost
 * compositionend would otherwise leave the editor deaf to keys.
 */
export const compositionGuard: Extension = [
  composingField,
  EditorView.domEventHandlers({
    compositionstart: (_event, view) => {
      view.dispatch({ effects: setComposing.of(true) });
      return false;
    },
    compositionend: (_event, view) => {
      view.dispatch({ effects: setComposing.of(false) });
      return false;
    },
    blur: (_event, view) => {
      if (view.state.field(composingField, false)) view.dispatch({ effects: setComposing.of(false) });
      return false;
    },
  }),
];

/** True while an input method is composing in this editor. */
export function isComposing(state: EditorState): boolean {
  return state.field(composingField, false) ?? false;
}

/**
 * Wrap a command so it reports "handled" (swallowing the keystroke) while an
 * IME is composing: Cmd+D must not add cursors and Enter must not commit a
 * candidate twice while the user is still composing CJK text.
 */
export function guardedByComposition(command: Command): Command {
  return (target) => (isComposing(target.state) ? true : command(target));
}

/**
 * Auto-closing brackets and quotes. Skipped while an input method is composing
 * (CJK input commits through composition) and in read-only documents.
 */
export function autoCloseBrackets(): Extension {
  return [
    closedBrackets,
    EditorView.inputHandler.of((view, from, to, text) => {
      if (view.composing || view.compositionStarted || view.state.readOnly) return false;
      if (text.length !== 1) return false;
      const main = view.state.selection.main;
      if (from !== main.from || to !== main.to) return false;
      const tr = bracketInput(view.state, text);
      if (!tr) return false;
      view.dispatch(tr);
      return true;
    }),
  ];
}

/* ------------------------------------------------------------------ */
/* Line endings                                                        */
/* ------------------------------------------------------------------ */

/** "\r\n" when the file uses CRLF anywhere, otherwise "\n" (mixed falls back to LF). */
export function fileEol(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Serialise editor text with the file's original EOL. CodeMirror stores "\n"
 * internally, so writing doc.toString() would silently turn a CRLF file into a
 * LF one on the first save. The trailing newline is part of the document text
 * and survives the conversion.
 */
export function serializeEol(text: string, eol: "\n" | "\r\n"): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  return eol === "\n" ? normalized : normalized.replace(/\n/g, "\r\n");
}

/** Document text with the editor's configured line separator. */
export function documentText(state: EditorState): string {
  return state.doc.sliceString(0, state.doc.length, state.lineBreak);
}

/* ------------------------------------------------------------------ */
/* Markdown comments                                                   */
/* ------------------------------------------------------------------ */

/**
 * Markdown has no line comment, so Cmd+/ follows VS Code and wraps the
 * selection / line in an HTML comment. Lowest precedence: a language-provided
 * commentTokens definition always wins.
 */
export function htmlCommentFallback(): Extension {
  return Prec.lowest(
    EditorState.languageData.of(() => [{ commentTokens: { block: { open: "<!--", close: "-->" } } }]),
  );
}


