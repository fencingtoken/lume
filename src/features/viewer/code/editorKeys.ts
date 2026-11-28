import { EditorState, Prec, type Extension } from "@codemirror/state";
import {
  EditorView,
  ViewPlugin,
  keymap,
  type Command,
  type KeyBinding,
  type ViewUpdate,
} from "@codemirror/view";
import { history, selectLine } from "@codemirror/commands";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchPanelOpen,
  setSearchQuery,
} from "@codemirror/search";
import type { TFn } from "@/i18n";
import { SEARCH_MATCH_CAP } from "./editor";
import { FIND_EXPAND_EVENT, createFindPanel } from "./findPanel";
import {
  autoCloseBrackets,
  commentFallback,
  compositionGuard,
  deleteBracketPair,
  guardedByComposition,
  findAgain,
  findSeed,
  indentationFor,
  indentOrInsertTab,
  insertBlankLineAbove,
  lineStartSmart,
  joinTyping,
  outdentSelection,
  queryWithSearch,
  selectionFollowsQuery,
  setQueryKeepingSelection,
} from "./editorHabits";

/*
 * Wiring layer for macOS editing habits (VS Code / Sublime Text / Xcode).
 * One implementation serves the code viewer and both Markdown edit styles:
 * the find panel, line/indent keys, auto-closing brackets, detected
 * indentation, comment fallbacks and word-sized undo steps.
 */

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */

/** History with word-sized undo steps (editorHabits.joinTyping). */
export function wordHistory(): Extension {
  return history({ joinToEvent: joinTyping });
}

/* ------------------------------------------------------------------ */
/* Find                                                                */
/* ------------------------------------------------------------------ */

/** Localised strings for CodeMirror's built-in search panel. */
export function searchPhrases(t: TFn, labels?: Record<string, string>): Record<string, string> {
  const table: Record<string, string> = {
    Find: t("viewer.find"),
    Replace: t("viewer.replace"),
    next: t("viewer.next"),
    previous: t("viewer.previous"),
    all: t("viewer.findAll"),
    "match case": t("viewer.matchCase"),
    regexp: t("viewer.regexp"),
    "by word": t("viewer.byWord"),
    replace: t("viewer.replace"),
    "replace all": t("viewer.replaceAll"),
    close: t("common.close"),
    "current match": t("viewer.currentMatch"),
    "replaced match on line $": t("code.replacedMatchLine"),
    "replaced $ matches": t("code.replacedMatches"),
    "on line": t("code.onLine"),
  };
  return labels ? { ...table, ...labels } : table;
}

function panelField(view: EditorView, replace: boolean): HTMLInputElement | null {
  const selector = replace && !view.state.readOnly ? ".cm-search input[name=replace]" : ".cm-search input[main-field]";
  return view.dom.querySelector<HTMLInputElement>(selector);
}

/**
 * Cmd+F / Cmd+Option+F for an editor that uses CodeMirror's search panel. From
 * the editor: seed the query (editorHabits.findSeed) and focus the field. From
 * inside the panel: select the field's text (macOS habit).
 */
export function openFind(view: EditorView, replace = false): boolean {
  const active = view.root.activeElement;
  const panel = view.dom.querySelector(".cm-search");
  const fromPanel = Boolean(panel && active && panel.contains(active));
  const seed = fromPanel ? null : findSeed(view.state);
  if (!searchPanelOpen(view.state)) {
    const before = getSearchQuery(view.state);
    openSearchPanel(view);
    // The panel seeds its own query from any short selection (newlines
    // included); put the previous query back before applying ours.
    view.dispatch(setQueryKeepingSelection(before));
  }
  if (seed !== null) view.dispatch({ effects: setSearchQuery.of(queryWithSearch(view.state, seed)) });
  // Cmd+Alt+F: reveal the folded replace row before focusing its field.
  if (replace) view.dom.querySelector(".cm-search")?.dispatchEvent(new CustomEvent(FIND_EXPAND_EVENT));
  const field = panelField(view, replace);
  if (field) {
    field.focus();
    field.select();
  }
  return true;
}

/** Escape: close the panel but leave the selection on the current match. */
const closeFindKeepingSelection: Command = (view) => {
  if (!searchPanelOpen(view.state)) return false;
  closeSearchPanel(view);
  return true;
};

/**
 * Cmd+E (Xcode "Use Selection for Find") in the code viewer: the selection or
 * word at the cursor becomes the query and every match lights up, without
 * opening the search panel; Cmd+G then walks the matches. Markdown keeps its
 * own Cmd+E (inline code), so this binding is opt-in.
 */
const selectForFind: Command = (view) => {
  const seed = findSeed(view.state);
  if (seed === null) return false;
  view.dispatch({ effects: setSearchQuery.of(queryWithSearch(view.state, seed)) });
  return true;
};

function findKeys(useSelectionFind: boolean): KeyBinding[] {
  const keys: KeyBinding[] = [
    {
      key: "Mod-f",
      run: guardedByComposition((view) => openFind(view, false)),
      scope: "editor search-panel",
      preventDefault: true,
    },
    {
      key: "Mod-Alt-f",
      run: guardedByComposition((view) => openFind(view, true)),
      scope: "editor search-panel",
      preventDefault: true,
    },
    {
      key: "Mod-g",
      run: guardedByComposition((view) => findAgain(view, findNext)),
      shift: guardedByComposition((view) => findAgain(view, findPrevious)),
      scope: "editor search-panel",
      preventDefault: true,
    },
    {
      key: "F3",
      run: guardedByComposition((view) => findAgain(view, findNext)),
      shift: guardedByComposition((view) => findAgain(view, findPrevious)),
      scope: "editor search-panel",
      preventDefault: true,
    },
    {
      key: "Escape",
      run: closeFindKeepingSelection,
      scope: "editor search-panel",
      preventDefault: true,
    },
  ];
  if (useSelectionFind) {
    keys.push({
      key: "Mod-e",
      run: guardedByComposition(selectForFind),
      scope: "editor search-panel",
      preventDefault: true,
    });
  }
  return keys;
}

export interface MatchCount {
  /** 1-based index of the current match, 0 when there is none. */
  current: number;
  total: number;
  capped: boolean;
}

/** Matches of the query and which one the selection is on (or next after it). */
export function countMatches(state: EditorState, query: import("@codemirror/search").SearchQuery): MatchCount {
  if (!query.valid) return { current: 0, total: 0, capped: false };
  const { from, to } = state.selection.main;
  let total = 0;
  let current = 0;
  try {
    const cursor = query.getCursor(state);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      if (next.value.to === next.value.from) continue;
      total += 1;
      if (current === 0 && next.value.from >= from) current = total;
      else if (next.value.from === from && next.value.to === to) current = total;
      if (total >= SEARCH_MATCH_CAP) return { current, total, capped: true };
    }
  } catch {
    return { current: 0, total: 0, capped: false };
  }
  if (total > 0 && current === 0) current = 1;
  return { current, total, capped: false };
}

export interface FindCountLabels {
  count: (current: number, total: string) => string;
  none: () => string;
}

/** "3/12" next to the field of CodeMirror's search panel. */
export function panelMatchCount(labels: FindCountLabels): Extension {
  return ViewPlugin.fromClass(
    class {
      private node: HTMLElement | null = null;
      private last = "";
      private readonly view: EditorView;
      constructor(view: EditorView) {
        this.view = view;
        this.render();
      }
      update(update: ViewUpdate) {
        const queryChanged = getSearchQuery(update.state) !== getSearchQuery(update.startState);
        const panelChanged = searchPanelOpen(update.state) !== searchPanelOpen(update.startState);
        if (update.docChanged || update.selectionSet || queryChanged || panelChanged) this.render();
      }
      private render() {
        const view = this.view;
        if (!searchPanelOpen(view.state)) {
          this.node = null;
          this.last = "";
          return;
        }
        const field = view.dom.querySelector(".cm-search input[main-field]");
        if (!field) return;
        // Lume's panel (findPanel.ts) ships its own slot inside the field box.
        const slot = view.dom.querySelector<HTMLElement>(".cm-search .cm-search-count");
        if (slot) this.node = slot;
        if (!this.node || !this.node.isConnected) {
          this.node = document.createElement("span");
          this.node.className = "cm-search-count";
          this.node.setAttribute("aria-live", "polite");
          field.after(this.node);
        }
        const query = getSearchQuery(view.state);
        let text = "";
        if (query.valid) {
          const count = countMatches(view.state, query);
          text = count.total ? labels.count(count.current, count.total + (count.capped ? "+" : "")) : labels.none();
        }
        if (text !== this.last) {
          this.node.textContent = text;
          this.last = text;
        }
      }
    },
  );
}

/** Notifies when the search panel opens or closes (toolbar/pane bookkeeping). */
export function findPanelWatcher(onChange: (open: boolean) => void): Extension {
  return ViewPlugin.fromClass(
    class {
      private open: boolean;
      constructor(view: EditorView) {
        this.open = searchPanelOpen(view.state);
      }
      update(update: ViewUpdate) {
        const open = searchPanelOpen(update.state);
        if (open === this.open) return;
        this.open = open;
        onChange(open);
      }
    },
  );
}

export interface SearchHabitsOptions {
  t: TFn;
  /** Bind Cmd+E as Use Selection for Find (code viewer; Markdown keeps inline code). */
  useSelectionFind?: boolean;
  /** Panel opened/closed, e.g. to keep a toolbar button's state in sync. */
  onPanelChange?: (open: boolean) => void;
}

/**
 * Find habits for one editor: CodeMirror's search panel with Cmd+F / Cmd+E /
 * Cmd+G / Shift+Cmd+G / Cmd+Alt+F, Enter/Shift+Enter in the field, Escape
 * leaving the cursor on the current match, a live "3/12" count, and the usual
 * case / whole-word / regex toggles. Identical for the code viewer and Markdown.
 */
export function searchHabits(options: SearchHabitsOptions): Extension {
  const keys: KeyBinding[] = findKeys(options.useSelectionFind ?? false);
  return [
    search({ top: true, createPanel: createFindPanel }),
    EditorState.phrases.of(searchPhrases(options.t)),
    Prec.high(keymap.of(keys)),
    selectionFollowsQuery,
    panelMatchCount({
      count: (current, total) => options.t("code.findCount", { current, total }),
      none: () => options.t("code.noMatches"),
    }),
    options.onPanelChange ? findPanelWatcher(options.onPanelChange) : [],
    // Pale highlight of the same text elsewhere, only for a real selection.
    highlightSelectionMatches({ highlightWordAroundCursor: false, wholeWords: true, maxMatches: 120 }),
  ];
}

/* ------------------------------------------------------------------ */
/* Line / indentation / input habits                                    */
/* ------------------------------------------------------------------ */

/**
 * Line and indentation keys shared by every editor. Bound before CodeMirror's
 * defaultKeymap; Markdown's own Tab (list indent) and Backspace (markup) run
 * first through their higher precedence.
 */
const sharedKeys: KeyBinding[] = [
  // macOS smart home: first non-blank, then column 0 (and back).
  { key: "Mod-ArrowLeft", run: guardedByComposition(lineStartSmart), preventDefault: true },
  // VS Code / Sublime: Cmd+L selects the line (repeat to extend). CodeMirror's
  // macOS default is Ctrl+L; Cmd+L would otherwise cycle the theme.
  { key: "Mod-l", run: guardedByComposition(selectLine), preventDefault: true },
  { key: "Mod-Shift-Enter", run: guardedByComposition(insertBlankLineAbove), preventDefault: true },
  { key: "Tab", run: guardedByComposition(indentOrInsertTab), shift: guardedByComposition(outdentSelection) },
  { key: "Backspace", run: deleteBracketPair },
];

export interface EditingHabitsOptions {
  path: string;
  /** Initial document text, for indentation detection. */
  text: string;
}

/**
 * Editing habits for one editor: shared keys, auto-closing brackets, detected
 * indentation and comment fallbacks. Read-only editors are safe: every
 * modification command returns false when the document is read-only.
 */
export function editingHabits(options: EditingHabitsOptions): Extension {
  return [
    compositionGuard,
    keymap.of(sharedKeys),
    autoCloseBrackets(),
    indentationFor(options.text),
    Prec.lowest(commentFallback(options.path)),
  ];
}
