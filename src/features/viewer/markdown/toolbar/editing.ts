import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { deleteMarkupBackward, insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { placeholdersFor, type PlaceholderT } from "./placeholders";
import { placeholdersFacet, type MarkdownPlaceholders, type MdCommand } from "./context";
import { toggleBold, toggleInlineCode, toggleItalic, toggleStrike } from "./inline";
import { linkSelectionTo, toggleLink } from "./link";
import { indentListItem, outdentListItem } from "./listIndent";
import { codeBlockLanguage } from "./insert";

/** Enter on an empty item leaves the list (no loose-list blank line first). */
export const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

const listeners = new WeakMap<EditorView, Set<() => void>>();

/** Run cb whenever the view's document, selection, focus or editability changes. */
export function onEditorUpdate(view: EditorView, cb: () => void): () => void {
  let set = listeners.get(view);
  if (!set) listeners.set(view, (set = new Set()));
  set.add(cb);
  return () => set.delete(cb);
}

const sync = EditorView.updateListener.of((update) => {
  const set = listeners.get(update.view);
  if (!set || set.size === 0) return;
  if (update.docChanged || update.selectionSet || update.focusChanged || update.startState.readOnly !== update.state.readOnly) {
    for (const cb of [...set]) cb();
  }
});

const outsideCode = (cmd: MdCommand): MdCommand => (target) => codeBlockLanguage(target.state) === null && cmd(target);

const editingKeys = keymap.of([
  { key: "Mod-b", run: toggleBold, preventDefault: true },
  { key: "Mod-i", run: toggleItalic, preventDefault: true },
  { key: "Mod-e", run: toggleInlineCode, preventDefault: true },
  { key: "Mod-k", run: toggleLink, preventDefault: true },
  { key: "Mod-Shift-x", run: toggleStrike, preventDefault: true },
  { key: "Enter", run: (view) => !view.state.readOnly && continueMarkup(view) },
  { key: "Backspace", run: (view) => !view.state.readOnly && deleteMarkupBackward(view) },
  { key: "Tab", run: outsideCode(indentListItem) },
  { key: "Shift-Tab", run: outsideCode(outdentListItem) },
]);

/** Pasting a URL over a one-line selection turns the selection into a link. */
const pasteLink = EditorView.domEventHandlers({
  paste(event, view) {
    if (view.state.readOnly || view.state.selection.ranges.length > 1) return false;
    const data = event.clipboardData;
    if (!data || data.files.length > 0) return false;
    const spec = linkSelectionTo(view.state, data.getData("text/plain"));
    if (!spec) return false;
    event.preventDefault();
    view.dispatch(view.state.update(spec, { userEvent: "input.paste", scrollIntoView: true }));
    return true;
  },
});

export interface MarkdownEditingOptions {
  /** Localised placeholders; pass placeholdersFor(t) or a partial table. */
  placeholders?: Partial<MarkdownPlaceholders>;
  /** Shortcut: build placeholders from the app translator. */
  t?: PlaceholderT;
}

/**
 * Markdown editing helpers for both edit styles: Cmd+B/I/E/K and Cmd+Shift+X,
 * list/task/quote continuation on Enter (exits on an empty item), Backspace
 * over markup, Tab/Shift-Tab list indent, URL paste over a selection, and the
 * update listener MarkdownInsertToolbar subscribes to.
 */
export function markdownEditing(options: MarkdownEditingOptions = {}): Extension {
  const placeholders = { ...(options.t ? placeholdersFor(options.t) : {}), ...options.placeholders };
  return [Prec.high(editingKeys), pasteLink, sync, placeholdersFacet.of(placeholders)];
}
