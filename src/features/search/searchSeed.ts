import { EditorView } from "@codemirror/view";

/**
 * ⇧⌘F seeds the search field with the editor's selection (VS Code
 * `search.seedOnFocus` behaviour for a selection): only a non-empty,
 * single-line selection counts. The last focused editor still answers when
 * focus already moved to the tree or the sidebar.
 */

const MAX_SEED_LENGTH = 500;

let lastEditor: HTMLElement | null = null;
let pendingSeed: string | null = null;

if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(".cm-editor") : null;
      if (target) lastEditor = target;
    },
    true,
  );
}

function usable(text: string | null | undefined): string | null {
  if (!text || text.length > MAX_SEED_LENGTH || /[\r\n]/.test(text) || !text.trim()) return null;
  return text;
}

/** The selection ⇧⌘F should search for, or null. */
export function selectionSeed(): string | null {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const editorDom = active?.closest<HTMLElement>(".cm-editor") ?? (lastEditor?.isConnected ? lastEditor : null);
  if (editorDom) {
    const view = EditorView.findFromDOM(editorDom);
    if (view) {
      const range = view.state.selection.main;
      if (!range.empty) return usable(view.state.sliceDoc(range.from, range.to));
      // An editor with the focus and no selection: the field keeps its text.
      if (active && editorDom.contains(active)) return null;
    }
  }
  // Rendered documents (Markdown preview, HTML) select DOM text.
  if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return null;
  return usable(window.getSelection()?.toString());
}

export function setPendingSearchSeed(text: string | null): void {
  pendingSeed = text;
}

/** Take the seed once; the search panel applies it when it focuses. */
export function takeSearchSeed(): string | null {
  const text = pendingSeed;
  pendingSeed = null;
  return text;
}
