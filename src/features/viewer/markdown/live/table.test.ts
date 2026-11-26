import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { formatTableText, splitRow, textWidth } from "./tableModel";
import {
  addColumnRight,
  addRowBelow,
  deleteColumn,
  deleteRow,
  moveColumnRight,
  moveRowDown,
  nextCell,
  prevCell,
  setColumnAlignment,
  tableAt,
  tableEnter,
} from "./table";

/** Minimal view stand-in: commands only read state and dispatch. */
function fakeView(doc: string, cursor: number, readOnly = false) {
  const holder = {
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: readOnly ? [EditorState.readOnly.of(true)] : [],
    }),
    dispatch(spec: TransactionSpec) {
      holder.state = holder.state.update(spec).state;
    },
  };
  return holder as typeof holder & EditorView;
}

const TABLE = "intro\n\n| a | bb |\n|---|:-:|\n| 1 | 2 |\n| 3 | 4 |\n\nafter";
const at = (needle: string) => TABLE.indexOf(needle);

test("splitRow keeps escaped pipes inside cells", () => {
  assert.deepEqual(splitRow("| a \\| b | c |"), ["a \\| b", "c"]);
  assert.deepEqual(splitRow("a | b"), ["a", "b"]);
});

test("formatTableText pads columns and writes alignment colons", () => {
  assert.equal(
    formatTableText("|a|bb|\n|-|:-:|\n|long cell|2|"),
    "| a         | bb  |\n| --------- | :-: |\n| long cell |  2  |",
  );
});

test("wide characters count as two columns", () => {
  assert.equal(textWidth("中文"), 4);
  assert.equal(formatTableText("|中文|x|\n|-|-|\n|a|b|"), "| 中文 | x   |\n| ---- | --- |\n| a    | b   |");
});

test("tableAt finds row and column, and ignores code blocks", () => {
  const info = tableAt(EditorState.create({ doc: TABLE }), at("2 |"));
  assert.ok(info);
  assert.equal(info.row, 1);
  assert.equal(info.col, 1);
  assert.deepEqual(info.align, ["none", "center"]);
  assert.equal(tableAt(EditorState.create({ doc: TABLE }), at("intro")), null);
});

test("nextCell aligns, selects the next cell and adds a row past the end", () => {
  const view = fakeView(TABLE, at("| a"));
  assert.ok(nextCell(view));
  const { from, to } = view.state.selection.main;
  assert.equal(view.state.sliceDoc(from, to), "bb");
  const last = fakeView(TABLE, at("4 |"));
  assert.ok(nextCell(last));
  assert.equal(tableAt(last.state)?.rows.length, 4);
  assert.equal(tableAt(last.state)?.row, 3);
  assert.ok(prevCell(last));
  assert.equal(last.state.sliceDoc(last.state.selection.main.from, last.state.selection.main.to), "4");
});

test("row and column edits keep the table well formed", () => {
  const view = fakeView(TABLE, at("1 |"));
  assert.ok(addRowBelow(view));
  assert.ok(addColumnRight(view));
  let info = tableAt(view.state);
  assert.equal(info?.rows.length, 4);
  assert.equal(info?.align.length, 3);
  assert.ok(deleteColumn(view));
  assert.ok(deleteRow(view));
  info = tableAt(view.state);
  assert.deepEqual(info?.rows, [["a", "bb"], ["1", "2"], ["3", "4"]]);
  assert.ok(view.state.doc.toString().endsWith("\n\nafter"));
});

test("move and align commands", () => {
  const view = fakeView(TABLE, at("1 |"));
  assert.ok(moveRowDown(view));
  assert.deepEqual(tableAt(view.state)?.rows.slice(1), [["3", "4"], ["1", "2"]]);
  assert.ok(moveColumnRight(view));
  assert.deepEqual(tableAt(view.state)?.rows[0], ["bb", "a"]);
  assert.ok(setColumnAlignment("right")(view));
  assert.deepEqual(tableAt(view.state)?.align, ["center", "right"]);
});

test("Enter adds a row on the last row and an empty last row exits", () => {
  const view = fakeView(TABLE, at("4 |"));
  assert.ok(tableEnter(view));
  assert.equal(tableAt(view.state)?.rows.length, 4);
  assert.ok(tableEnter(view));
  assert.equal(tableAt(view.state), null);
  const head = view.state.selection.main.head;
  assert.equal(view.state.doc.lineAt(head).text, "");
  assert.equal(view.state.doc.line(view.state.doc.lineAt(head).number - 1).text, "| 3   |  4  |");
});

test("commands do nothing when read-only or outside a table", () => {
  assert.equal(nextCell(fakeView(TABLE, at("1 |"), true)), false);
  assert.equal(addRowBelow(fakeView(TABLE, 0)), false);
});
