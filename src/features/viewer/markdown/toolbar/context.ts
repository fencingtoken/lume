import { Facet, type EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";

/**
 * A command over anything with a state and a dispatch: an EditorView, or a
 * { state, dispatch } pair in unit tests. Same shape as CodeMirror's
 * StateCommand, so every command here is also a valid keymap binding.
 */
export type MdCommand = (target: { state: EditorState; dispatch: (tr: Transaction) => void }) => boolean;

/** Placeholder text inserted (and selected) when a command runs without a selection. */
export interface MarkdownPlaceholders {
  bold: string;
  italic: string;
  strike: string;
  code: string;
  linkText: string;
  linkUrl: string;
  heading: string;
  listItem: string;
  quote: string;
  math: string;
  mathBlock: string;
  tableColumn: string;
}

export const DEFAULT_PLACEHOLDERS: MarkdownPlaceholders = {
  bold: "bold text",
  italic: "italic text",
  strike: "struck text",
  code: "code",
  linkText: "link text",
  linkUrl: "https://",
  heading: "Heading",
  listItem: "",
  quote: "",
  math: "E = mc^2",
  mathBlock: "\\int_0^1 x^2 \\, dx",
  tableColumn: "Column",
};

/** Localised placeholders; markdownEditing({ placeholders }) provides it. */
export const placeholdersFacet = Facet.define<Partial<MarkdownPlaceholders>, MarkdownPlaceholders>({
  combine: (values) => Object.assign({}, DEFAULT_PLACEHOLDERS, ...values),
});

export function placeholder(state: EditorState, key: keyof MarkdownPlaceholders): string {
  return state.facet(placeholdersFacet)[key];
}

/** Wrap a state -> spec function into a command that respects readOnly. */
export function command(build: (state: EditorState) => TransactionSpec | null): MdCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const spec = build(state);
    if (!spec) return false;
    dispatch(state.update(spec, { scrollIntoView: true, userEvent: "input.format" }));
    return true;
  };
}
