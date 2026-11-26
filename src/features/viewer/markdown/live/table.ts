import { EditorSelection, Prec, type EditorState, type Extension } from "@codemirror/state";
import { keymap, type Command, type EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import {
  columnAt,
  columnCount,
  formatModel,
  insertColumn,
  insertRow,
  isDelimiterRow,
  parseTable,
  removeColumn,
  removeRow,
  swapColumns,
  swapRows,
  withAlignment,
  type TableAlign,
  type TableModel,
} from "./tableModel";

export type { TableAlign, TableModel } from "./tableModel";
export { formatTableText } from "./tableModel";

/**
 * GFM table commands for the Markdown editor (toolbar + table keymap).
 *
 * Tables are found by scanning lines around the cursor, so they work in the
 * plain style too; fenced and indented code is skipped through the syntax tree.
 */

export interface TableInfo {
  /** Document range of the whole table (header line start to last row end). */
  from: number;
  to: number;
  /** Header first; the delimiter row is not included. */
  rows: string[][];
  align: TableAlign[];
  /** Row of the position: 0 = header (also on the delimiter line), 1.. = body. */
  row: number;
  col: number;
  /** First line number of the table. */
  startLine: number;
}

const CODE_NODES = new Set(["FencedCode", "CodeBlock", "CodeText", "HTMLBlock", "CommentBlock"]);

function inCode(state: EditorState, pos: number): boolean {
  for (let node: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(pos, 1); node; ) {
    if (CODE_NODES.has(node.name)) return true;
    node = node.parent as typeof node;
  }
  return false;
}

function isTableLine(text: string): boolean {
  return text.includes("|") && text.trim().length > 0;
}

/** The GFM table at pos, or null. */
export function tableAt(state: EditorState, pos = state.selection.main.head): TableInfo | null {
  const doc = state.doc;
  const here = doc.lineAt(pos);
  if (!isTableLine(here.text) || inCode(state, pos)) return null;
  let first = here.number;
  while (first > 1 && isTableLine(doc.line(first - 1).text)) first--;
  let last = here.number;
  while (last < doc.lines && isTableLine(doc.line(last + 1).text)) last++;
  // The header is the line right before the first delimiter row of the block.
  let header = -1;
  for (let n = first + 1; n <= last; n++) {
    if (isDelimiterRow(doc.line(n).text)) {
      header = n - 1;
      break;
    }
  }
  if (header < 0 || here.number < header) return null;
  const lines: string[] = [];
  for (let n = header; n <= last; n++) lines.push(doc.line(n).text);
  const model = parseTable(lines);
  if (!model) return null;
  const index = here.number - header;
  const row = index <= 1 ? 0 : index - 1;
  const col = Math.min(columnAt(here.text, pos - here.from), columnCount(model) - 1);
  return {
    from: doc.line(header).from,
    to: doc.line(last).to,
    rows: model.rows,
    align: model.align,
    row,
    col,
    startLine: header,
  };
}

export function isInTable(state: EditorState): boolean {
  return tableAt(state) !== null;
}

interface Edit {
  model: TableModel;
  row: number;
  col: number;
  /** Select the whole cell content instead of placing the cursor after it. */
  select?: boolean;
}

function apply(view: EditorView, edit: (info: TableInfo, model: TableModel) => Edit | null): boolean {
  const state = view.state;
  if (state.readOnly) return false;
  const info = tableAt(state);
  if (!info) return false;
  const next = edit(info, { rows: info.rows, align: info.align });
  if (!next) return false;
  const formatted = formatModel(next.model);
  const row = Math.max(0, Math.min(next.model.rows.length - 1, next.row));
  const col = Math.max(0, Math.min(columnCount(next.model) - 1, next.col));
  const start = info.from + formatted.cells[row][col];
  const length = next.model.rows[row]?.[col]?.length ?? 0;
  const selection = next.select && length > 0
    ? EditorSelection.range(start, start + length)
    : EditorSelection.cursor(start + length);
  view.dispatch({
    changes: { from: info.from, to: info.to, insert: formatted.text },
    selection,
    scrollIntoView: true,
    userEvent: "input.table",
  });
  return true;
}

export const formatTable: Command = (view) => apply(view, (info, model) => ({ model, row: info.row, col: info.col }));

export const addRowAbove: Command = (view) =>
  apply(view, (info, model) => {
    const at = Math.max(1, info.row);
    return { model: insertRow(model, at), row: at, col: info.col };
  });

export const addRowBelow: Command = (view) =>
  apply(view, (info, model) => {
    const at = info.row + 1;
    return { model: insertRow(model, at), row: at, col: info.col };
  });

export const addColumnLeft: Command = (view) =>
  apply(view, (info, model) => ({ model: insertColumn(model, info.col), row: info.row, col: info.col }));

export const addColumnRight: Command = (view) =>
  apply(view, (info, model) => ({ model: insertColumn(model, info.col + 1), row: info.row, col: info.col + 1 }));

export const deleteRow: Command = (view) =>
  apply(view, (info, model) => {
    if (info.row === 0) return null;
    return { model: removeRow(model, info.row), row: Math.min(info.row, model.rows.length - 2), col: info.col };
  });

export const deleteColumn: Command = (view) =>
  apply(view, (info, model) => {
    if (columnCount(model) <= 1) return null;
    return { model: removeColumn(model, info.col), row: info.row, col: Math.max(0, info.col - (info.col === columnCount(model) - 1 ? 1 : 0)) };
  });

/** Deletes the whole table (used when the last column would go). */
export const deleteTable: Command = (view) => {
  if (view.state.readOnly) return false;
  const info = tableAt(view.state);
  if (!info) return false;
  const doc = view.state.doc;
  const to = info.to < doc.length ? info.to + 1 : info.to;
  view.dispatch({ changes: { from: info.from, to }, userEvent: "delete.table" });
  return true;
};

export const moveRowUp: Command = (view) =>
  apply(view, (info, model) => (info.row <= 1 ? null : { model: swapRows(model, info.row, info.row - 1), row: info.row - 1, col: info.col }));

export const moveRowDown: Command = (view) =>
  apply(view, (info, model) =>
    info.row < 1 || info.row >= model.rows.length - 1 ? null : { model: swapRows(model, info.row, info.row + 1), row: info.row + 1, col: info.col },
  );

export const moveColumnLeft: Command = (view) =>
  apply(view, (info, model) => (info.col <= 0 ? null : { model: swapColumns(model, info.col, info.col - 1), row: info.row, col: info.col - 1 }));

export const moveColumnRight: Command = (view) =>
  apply(view, (info, model) =>
    info.col >= columnCount(model) - 1 ? null : { model: swapColumns(model, info.col, info.col + 1), row: info.row, col: info.col + 1 },
  );

export function setColumnAlignment(align: TableAlign): Command {
  return (view) => apply(view, (info, model) => ({ model: withAlignment(model, info.col, align), row: info.row, col: info.col }));
}

/** Tab: aligns the table and selects the next cell; past the last cell a row is added. */
export const nextCell: Command = (view) =>
  apply(view, (info, model) => {
    const count = columnCount(model);
    if (info.col + 1 < count) return { model, row: info.row, col: info.col + 1, select: true };
    if (info.row + 1 < model.rows.length) return { model, row: info.row + 1, col: 0, select: true };
    return { model: insertRow(model, model.rows.length), row: model.rows.length, col: 0 };
  });

/** Shift-Tab: aligns the table and selects the previous cell. */
export const prevCell: Command = (view) =>
  apply(view, (info, model) => {
    const count = columnCount(model);
    if (info.col > 0) return { model, row: info.row, col: info.col - 1, select: true };
    if (info.row > 0) return { model, row: info.row - 1, col: count - 1, select: true };
    return { model, row: 0, col: 0, select: true };
  });

/**
 * Enter: on the last row adds a row (an empty last row instead leaves the
 * table, like an empty list item); elsewhere moves down one row.
 */
export const tableEnter: Command = (view) => {
  const state = view.state;
  if (state.readOnly || state.selection.ranges.length > 1) return false;
  const info = tableAt(state);
  if (!info) return false;
  const last = info.rows.length - 1;
  if (info.row === last && last > 0 && info.rows[last].every((cell) => !cell.trim())) {
    const doc = state.doc;
    const lastLine = doc.lineAt(info.to);
    const from = lastLine.from > 0 ? lastLine.from - 1 : lastLine.from;
    view.dispatch({
      changes: { from, to: lastLine.to, insert: "\n" },
      selection: { anchor: from + 1 },
      scrollIntoView: true,
      userEvent: "input.table",
    });
    return true;
  }
  return apply(view, (current, model) =>
    current.row === last
      ? { model: insertRow(model, model.rows.length), row: model.rows.length, col: 0 }
      : { model, row: current.row + 1, col: current.col },
  );
};

/** Tab / Shift-Tab / Enter inside GFM tables; false everywhere else. */
export function markdownTableKeymap(): Extension {
  return Prec.high(
    keymap.of([
      { key: "Tab", run: nextCell, shift: prevCell },
      { key: "Enter", run: tableEnter },
    ]),
  );
}
