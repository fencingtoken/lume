import type { EditorState } from "@codemirror/state";
import { enclosingNode } from "./inline";
import { codeBlockLanguage } from "./insert";
import { headingLevel, listKind, parseLine, type ListKind } from "./lines";

/** What the toolbar shows as active for the main selection. */
export interface FormatState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: boolean;
  heading: number;
  list: ListKind | null;
  quote: boolean;
  /** Language of the fenced block at the cursor ("" when unlabeled), null outside one. */
  codeBlock: string | null;
  readOnly: boolean;
}

export function formatState(state: EditorState): FormatState {
  const { from, to } = state.selection.main;
  const line = state.doc.lineAt(state.selection.main.head);
  const parts = parseLine(line.text);
  const codeBlock = codeBlockLanguage(state);
  const inline = (name: string) => codeBlock === null && enclosingNode(state, from, to, name) !== null;
  return {
    bold: inline("StrongEmphasis"),
    italic: inline("Emphasis"),
    strike: inline("Strikethrough"),
    code: inline("InlineCode"),
    link: inline("Link"),
    heading: codeBlock === null ? headingLevel(line.text) : 0,
    list: codeBlock === null ? listKind(parts) : null,
    quote: codeBlock === null && parts.quote !== "",
    codeBlock,
    readOnly: state.readOnly,
  };
}
