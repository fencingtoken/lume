import type { EditorView, Panel, ViewUpdate } from "@codemirror/view";
import { runScopeHandlers } from "@codemirror/view";
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  replaceAll,
  replaceNext,
  selectMatches,
  setSearchQuery,
} from "@codemirror/search";
import { shortcut } from "@/lib/platform";

/*
 * Lume's find / replace panel for CodeMirror (search({ createPanel })). A
 * compact floating card in the editor's top-right corner, like VS Code / Zed:
 *
 *   [>] [ Find…            3/12  Aa ab .* ]  ↑ ↓ ≡ ×
 *       [ Replace…                       ]  Replace  All
 *
 * The markup keeps CodeMirror's hooks (.cm-search, input[main-field],
 * input[name=replace], button[name=...], .cm-search-count), so openFind,
 * panelMatchCount and the keymaps in editorKeys.ts work unchanged. Labels come
 * from the editor phrases (searchPhrases), names sit in title / aria-label.
 */

const ICON = {
  chevron: '<path d="m9 18 6-6-6-6"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  all: '<path d="M3 5h.01"/><path d="M3 12h.01"/><path d="M3 19h.01"/><path d="M8 5h13"/><path d="M8 12h13"/><path d="M8 19h13"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
};

function svg(paths: string): string {
  return (
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    paths +
    "</svg>"
  );
}

/** Event openFind sends so Cmd+Alt+F can reveal the replace row before focusing it. */
export const FIND_EXPAND_EVENT = "lm-find-expand";

class FindPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private readonly view: EditorView;
  private query: SearchQuery;
  private readonly search: HTMLInputElement;
  private readonly replace: HTMLInputElement;
  private readonly caseButton: HTMLButtonElement;
  private readonly wordButton: HTMLButtonElement;
  private readonly regexpButton: HTMLButtonElement;
  private readonly toggle: HTMLButtonElement;
  private readonly replaceRow: HTMLElement;
  private expanded: boolean;

  constructor(view: EditorView) {
    this.view = view;
    this.query = getSearchQuery(view.state);
    const phrase = (text: string) => view.state.phrase(text);

    const button = (name: string, label: string, content: string, className = "lm-find__btn") => {
      const node = document.createElement("button");
      node.type = "button";
      node.name = name;
      node.className = className;
      node.title = label;
      node.setAttribute("aria-label", label);
      node.innerHTML = content;
      // Keep the editor selection; the panel acts on it.
      node.addEventListener("mousedown", (event) => event.preventDefault());
      return node;
    };
    const field = (name: string, label: string) => {
      const input = document.createElement("input");
      input.type = "text";
      input.name = name;
      input.className = "lm-find__input";
      input.placeholder = label;
      input.setAttribute("aria-label", label);
      input.spellcheck = false;
      input.autocomplete = "off";
      input.addEventListener("input", () => this.commit());
      input.addEventListener("keyup", () => this.commit());
      return input;
    };

    this.search = field("search", phrase("Find"));
    this.search.setAttribute("main-field", "true");
    this.search.value = this.query.search;
    this.replace = field("replace", phrase("Replace"));
    this.replace.value = this.query.replace;

    const option = (name: string, label: string, glyph: string, on: boolean) => {
      const node = button(name, label, '<span aria-hidden="true">' + glyph + "</span>", "lm-find__opt");
      node.setAttribute("aria-pressed", String(on));
      node.addEventListener("click", () => {
        node.setAttribute("aria-pressed", String(node.getAttribute("aria-pressed") !== "true"));
        this.commit();
      });
      return node;
    };
    this.caseButton = option("case", phrase("match case"), "Aa", this.query.caseSensitive);
    this.wordButton = option("word", phrase("by word"), "ab", this.query.wholeWord);
    this.regexpButton = option("re", phrase("regexp"), ".*", this.query.regexp);

    const count = document.createElement("span");
    count.className = "cm-search-count";
    count.setAttribute("aria-live", "polite");

    const searchBox = document.createElement("div");
    searchBox.className = "lm-find__box";
    searchBox.append(this.search, count, this.caseButton, this.wordButton, this.regexpButton);

    const prev = button("prev", phrase("previous") + " · " + shortcut("shift+enter"), svg(ICON.up));
    prev.addEventListener("click", () => findPrevious(view));
    const next = button("next", phrase("next") + " · " + shortcut("enter"), svg(ICON.down));
    next.addEventListener("click", () => findNext(view));
    const all = button("select", phrase("all") + " · " + shortcut("alt+enter"), svg(ICON.all));
    all.addEventListener("click", () => selectMatches(view));
    const close = button("close", phrase("close") + " · Esc", svg(ICON.close));
    close.addEventListener("click", () => closeSearchPanel(view));

    this.toggle = button("toggle-replace", phrase("Replace") + " · " + shortcut("alt+mod+f"), svg(ICON.chevron), "lm-find__toggle");
    this.toggle.addEventListener("click", () => this.setExpanded(!this.expanded, true));

    const findRow = document.createElement("div");
    findRow.className = "lm-find__row";
    findRow.append(this.toggle, searchBox, prev, next, all, close);

    const replaceBox = document.createElement("div");
    replaceBox.className = "lm-find__box";
    replaceBox.append(this.replace);
    const replaceOne = button("replace", phrase("replace"), phrase("replace"), "lm-find__text");
    replaceOne.addEventListener("click", () => replaceNext(view));
    const replaceEvery = button("replaceAll", phrase("replace all"), phrase("replace all"), "lm-find__text");
    replaceEvery.addEventListener("click", () => replaceAll(view));
    this.replaceRow = document.createElement("div");
    this.replaceRow.className = "lm-find__row lm-find__row--replace";
    this.replaceRow.append(replaceBox, replaceOne, replaceEvery);

    this.dom = document.createElement("div");
    this.dom.className = "cm-search lm-find";
    this.dom.setAttribute("role", "search");
    this.dom.setAttribute("aria-label", phrase("Find"));
    this.dom.append(findRow, this.replaceRow);
    this.dom.addEventListener("keydown", (event) => this.keydown(event));
    this.dom.addEventListener(FIND_EXPAND_EVENT, () => this.setExpanded(true, false));

    this.expanded = Boolean(this.query.replace);
    this.applyReadOnly();
  }

  mount(): void {
    this.search.select();
  }

  update(update: ViewUpdate): void {
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) this.setQuery(effect.value);
      }
    }
    if (update.state.readOnly !== update.startState.readOnly) this.applyReadOnly();
  }

  private setQuery(query: SearchQuery): void {
    this.query = query;
    if (this.search.value !== query.search) this.search.value = query.search;
    if (this.replace.value !== query.replace) this.replace.value = query.replace;
    this.caseButton.setAttribute("aria-pressed", String(query.caseSensitive));
    this.wordButton.setAttribute("aria-pressed", String(query.wholeWord));
    this.regexpButton.setAttribute("aria-pressed", String(query.regexp));
    if (query.replace && !this.expanded) this.setExpanded(true, false);
  }

  private commit(): void {
    const query = new SearchQuery({
      search: this.search.value,
      replace: this.replace.value,
      caseSensitive: this.caseButton.getAttribute("aria-pressed") === "true",
      wholeWord: this.wordButton.getAttribute("aria-pressed") === "true",
      regexp: this.regexpButton.getAttribute("aria-pressed") === "true",
    });
    this.dom.toggleAttribute("data-invalid", Boolean(query.search) && !query.valid);
    if (query.eq(this.query)) return;
    this.query = query;
    this.view.dispatch({ effects: setSearchQuery.of(query) });
  }

  private setExpanded(expanded: boolean, focus: boolean): void {
    const canReplace = !this.view.state.readOnly;
    this.expanded = expanded && canReplace;
    this.replaceRow.hidden = !this.expanded;
    this.toggle.setAttribute("aria-expanded", String(this.expanded));
    this.dom.classList.toggle("is-replacing", this.expanded);
    if (focus) (this.expanded ? this.replace : this.search).focus();
  }

  private applyReadOnly(): void {
    const readOnly = this.view.state.readOnly;
    this.toggle.hidden = readOnly;
    this.dom.classList.toggle("is-readonly", readOnly);
    // Like CodeMirror's own panel, a read-only editor offers no replace field at all.
    if (readOnly) this.replaceRow.remove();
    else if (!this.replaceRow.isConnected) this.dom.append(this.replaceRow);
    this.setExpanded(this.expanded, false);
  }

  private keydown(event: KeyboardEvent): void {
    if (runScopeHandlers(this.view, event, "search-panel")) {
      event.preventDefault();
      return;
    }
    if (event.key !== "Enter" || event.isComposing) return;
    const target = event.target as HTMLElement;
    if (target === this.search) {
      event.preventDefault();
      if (event.altKey) selectMatches(this.view);
      else if (event.shiftKey) findPrevious(this.view);
      else findNext(this.view);
    } else if (target === this.replace) {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) replaceAll(this.view);
      else replaceNext(this.view);
    }
  }
}

/** createPanel for search(): Lume's floating find / replace card. */
export function createFindPanel(view: EditorView): Panel {
  return new FindPanel(view);
}
