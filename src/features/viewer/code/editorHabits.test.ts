import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorSelection, EditorState, type Transaction } from "@codemirror/state";
import { search, setSearchQuery, SearchQuery } from "@codemirror/search";
import {
  autoCloseBrackets,
  bracketInput,
  compositionGuard,
  guardedByComposition,
  lineStartSmart,
  setComposing,
  commentTokensForPath,
  deleteBracketPair,
  detectIndent,
  fileEol,
  findSeed,
  serializeEol,
} from "./editorHabits";
import { countMatches } from "./editorKeys";

function state(doc: string, from = 0, to = from, readOnly = false): EditorState {
  return EditorState.create({
    doc,
    selection: EditorSelection.single(from, to),
    extensions: [
      autoCloseBrackets(),
      search(),
      ...(readOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
}

test("serializeEol keeps the file's CRLF and trailing newline", () => {
  assert.equal(fileEol("a\r\nb\r\n"), "\r\n");
  assert.equal(fileEol("a\nb\n"), "\n");
  const crlf = serializeEol("a\nb\n", "\r\n");
  assert.equal(crlf, "a\r\nb\r\n");
  assert.equal(serializeEol("a\r\nb\r\n", "\r\n"), "a\r\nb\r\n");
  assert.equal(serializeEol("a\r\nb", "\n"), "a\nb");
  assert.equal(serializeEol("", "\r\n"), "");
});

test("findSeed takes a single-line selection, else the word at the cursor", () => {
  assert.equal(findSeed(state("alpha beta", 0, 5)), "alpha");
  assert.equal(findSeed(state("alpha beta", 6)), "beta");
  // Multi-line selections and CJK words never seed.
  assert.equal(findSeed(state("one\ntwo", 0, 7)), null);
  assert.equal(findSeed(state("\u4e2d\u6587\u6d4b\u8bd5", 2)), null);
  assert.equal(findSeed(state("x".repeat(200), 0, 200)), null);
});

test("detectIndent follows the file: spaces, width and tabs", () => {
  assert.deepEqual(detectIndent("function a() {\n  return 1;\n}\n"), { unit: "  ", tabs: false });
  assert.deepEqual(detectIndent("a\n    b\n        c\n"), { unit: "    ", tabs: false });
  assert.deepEqual(detectIndent("a\n\tb\n\tc\n"), { unit: "\t", tabs: true });
  assert.deepEqual(detectIndent("no indentation at all"), { unit: "  ", tabs: false });
});

test("comment tokens fall back per path without overriding languages", () => {
  assert.deepEqual(commentTokensForPath("/tmp/Makefile"), { line: "#" });
  assert.deepEqual(commentTokensForPath("/tmp/.env.local"), { line: "#" });
  assert.deepEqual(commentTokensForPath("/tmp/x.xml"), { block: { open: "<!--", close: "-->" } });
  // Rust has real comment tokens from its language package; no fallback needed.
  assert.equal(commentTokensForPath("/tmp/x.rs"), null);
  assert.equal(commentTokensForPath("/tmp/README"), null);
});

test("auto-closing brackets insert a pair and step over it", () => {
  const first = bracketInput(state(""), "(");
  assert.ok(first);
  const afterFirst = first.state;
  assert.equal(afterFirst.doc.toString(), "()");
  assert.equal(afterFirst.selection.main.head, 1);
  const second = bracketInput(afterFirst, ")");
  assert.ok(second);
  assert.equal(second.state.doc.toString(), "()");
  assert.equal(second.state.selection.main.head, 2);
});

test("typing inside a word does not auto-close", () => {
  assert.equal(bracketInput(state("word", 4), ")"), null);
});

test("auto-closing wraps a selection instead of replacing it", () => {
  const tr = bracketInput(state("foo bar", 0, 3), "(");
  assert.ok(tr);
  assert.equal(tr.state.doc.toString(), "(foo) bar");
  assert.equal(tr.state.selection.main.from, 1);
  assert.equal(tr.state.selection.main.to, 4);
});

test("backspace between an empty pair removes both characters", () => {
  const st = state("()", 1);
  let next: EditorState | null = null;
  const handled = deleteBracketPair({
    state: st,
    dispatch: (tr: Transaction) => {
      next = tr.state;
    },
  } as never);
  assert.equal(handled, true);
  assert.equal(next!.doc.toString(), "");
});

test("backspace pair deletion is inert in a read-only document", () => {
  const st = state("()", 1, 1, true);
  assert.equal(deleteBracketPair({ state: st, dispatch: () => {} } as never), false);
});

test("find count reports the selection's match index", () => {
  const query = new SearchQuery({ search: "one" });
  // Selection on the first match: 1 of 2.
  assert.deepEqual(countMatches(state("one two one two", 0, 3), query), { current: 1, total: 2, capped: false });
  // Selection between matches: the next match after it is current (2 of 2).
  assert.deepEqual(countMatches(state("one two one two", 4, 7), query), { current: 2, total: 2, capped: false });
});


test("Cmd+Left toggles the smart home between first non-blank and column 0", () => {
  const doc = "x\n  foo";
  const line = (state: EditorState) => state.doc.lineAt(state.selection.main.head);
  const column = (state: EditorState) => state.selection.main.head - line(state).from;
  let current = state(doc, doc.indexOf("o"), doc.indexOf("o"));
  let next: EditorState | null = null;
  const run = () => {
    next = null;
    lineStartSmart({ state: current, dispatch: (tr: Transaction) => (next = tr.state) } as never);
    if (!next) throw new Error("smart home did not dispatch");
    current = next;
    return column(current);
  };
  assert.equal(run(), 2);
  assert.equal(run(), 0);
  assert.equal(run(), 2);
});

test("commands are swallowed while an IME is composing", () => {
  const st = state("alpha beta");
  let ran = false;
  const command = guardedByComposition(() => {
    ran = true;
    return true;
  });
  assert.equal(command({ state: st, dispatch: () => {} } as never), true);
  assert.equal(ran, true);
  const composing = st.update({ effects: setComposing.of(true) }).state;
  assert.equal(command({ state: composing, dispatch: () => {} } as never), true);
  assert.equal(ran, true);
  // compositionGuard resets the flag: a plain state is not composing.
  const guardState = EditorState.create({ doc: "a", extensions: [compositionGuard] });
  assert.equal(command({ state: guardState, dispatch: () => {} } as never), true);
});
