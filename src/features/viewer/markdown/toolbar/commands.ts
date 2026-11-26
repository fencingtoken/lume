/**
 * Markdown formatting commands for the toolbar and keymap. Each is a
 * StateCommand-shaped function (view or { state, dispatch }) that returns
 * false when it does not apply or the editor is read-only.
 */
export type { MdCommand, MarkdownPlaceholders } from "./context";
export { DEFAULT_PLACEHOLDERS } from "./context";
export { toggleBold, toggleItalic, toggleStrike, toggleInlineCode, toggleInline, type InlineKind } from "./inline";
export { toggleLink, isUrl, linkSelectionTo } from "./link";
export { setHeading, toggleList, toggleBulletList, toggleOrderedList, toggleTaskList, toggleQuote } from "./blocks";
export {
  insertHorizontalRule,
  insertCodeBlock,
  insertTable,
  insertMermaid,
  insertMath,
  codeBlockLanguage,
  tableText,
} from "./insert";
export { indentListItem, outdentListItem } from "./listIndent";
