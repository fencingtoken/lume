import test from "node:test";
import assert from "node:assert/strict";
import { EditorSelection, EditorState } from "@codemirror/state";
import { run, stateOf } from "./testUtil.test-util";
import {
  toggleBold, toggleItalic, toggleStrike, toggleInlineCode, toggleLink,
  setHeading, toggleBulletList, toggleOrderedList, toggleTaskList, toggleQuote,
  insertHorizontalRule, insertCodeBlock, insertTable, insertMermaid, insertMath,
  codeBlockLanguage, linkSelectionTo, indentListItem, outdentListItem,
} from "./commands";
import { formatState } from "./formatState";

test("bold wraps a selection and selects the inner text", () => {
  assert.equal(run(toggleBold, "say «hello» now"), "say **«hello»** now");
});

test("bold trims surrounding spaces of the selection", () => {
  assert.equal(run(toggleBold, "say« hello »now"), "say **«hello»** now");
});

test("bold inside **x** unwraps, with a cursor or a selection", () => {
  assert.equal(run(toggleBold, "a **bo‸ld** b"), "a bo‸ld b");
  assert.equal(run(toggleBold, "a **b«ol»d** b"), "a b«ol»d b");
  assert.equal(run(toggleBold, "a «**bold**» b"), "a «bold» b");
});

test("bold without selection inserts a selected placeholder", () => {
  assert.equal(run(toggleBold, "x ‸"), "x **«bold text»**");
});

test("bold absorbs inner bold spans instead of nesting", () => {
  assert.equal(run(toggleBold, "«a **b** c»"), "**«a b c»**");
});

test("bold over lines wraps each line's content after list markers", () => {
  assert.equal(run(toggleBold, "- «one\n- two»"), "- **«one**\n- **two»**");
  assert.equal(run(toggleBold, "- «**one**\n- **two**»"), "- «one\n- two»");
});

test("italic inside bold wraps rather than unwrapping the bold", () => {
  assert.equal(run(toggleItalic, "**«x»**"), "***«x»***");
  assert.equal(run(toggleItalic, "*i‸t*"), "i‸t");
});

test("strike and inline code toggle", () => {
  assert.equal(run(toggleStrike, "«gone»"), "~~«gone»~~");
  assert.equal(run(toggleStrike, "~~go‸ne~~"), "go‸ne");
  assert.equal(run(toggleInlineCode, "«x»"), "`«x»`");
  assert.equal(run(toggleInlineCode, "a `c‸ode` b"), "a c‸ode b");
  assert.equal(run(toggleInlineCode, "«a`b»"), "`` «a`b» ``");
});

test("commands decline when read-only", () => {
  assert.equal(run(toggleBold, stateOf("«x»", [], true)), null);
  assert.equal(run(insertTable(2, 2), stateOf("", [], true)), null);
});

test("link: selection becomes text, URL selection becomes target", () => {
  assert.equal(run(toggleLink, "see «docs»"), "see [docs](«https://»)");
  assert.equal(run(toggleLink, "«https://a.dev/x»"), "[«link text»](https://a.dev/x)");
  assert.equal(run(toggleLink, "‸"), "[«link text»](https://)");
  assert.equal(run(toggleLink, "a [do‸cs](https://a.dev) b"), "a do‸cs b");
});

test("pasting a URL over a selection links it", () => {
  const spec = linkSelectionTo(stateOf("read «this»"), "https://en.wikipedia.org/wiki/A_(b)");
  assert.ok(spec);
  assert.deepEqual(spec.changes, { from: 5, to: 9, insert: "[this](<https://en.wikipedia.org/wiki/A_(b)>)" });
  assert.equal(linkSelectionTo(stateOf("read «this»"), "not a url"), null);
  assert.equal(linkSelectionTo(stateOf("read ‸this"), "https://a.dev"), null);
});

test("headings set, replace and clear levels", () => {
  assert.equal(run(setHeading(2), "Ti‸tle"), "## Ti‸tle");
  assert.equal(run(setHeading(3), "# Ti‸tle"), "### Ti‸tle");
  assert.equal(run(setHeading(0), "## Ti‸tle"), "Ti‸tle");
  assert.equal(run(setHeading(1), "‸"), "# «Heading»");
  assert.equal(run(setHeading(2), "> quo‸ted"), "> ## quo‸ted");
  assert.equal(run(setHeading(2), "## Ti‸tle"), null);
});

test("bullet list toggles on and off over several lines, skipping blanks", () => {
  assert.equal(run(toggleBulletList, "«a\n\nb»"), "- «a\n\n- b»");
  assert.equal(run(toggleBulletList, "«- a\n- b»"), "«a\nb»");
  assert.equal(run(toggleBulletList, "‸"), "- ‸");
});

test("ordered list numbers lines and continues the list above", () => {
  assert.equal(run(toggleOrderedList, "«a\nb\nc»"), "1. «a\n2. b\n3. c»");
  assert.equal(run(toggleOrderedList, "1. a\nb‸"), "1. a\n2. b‸");
  assert.equal(run(toggleOrderedList, "- a‸"), "1. a‸");
});

test("task list converts bullets and toggles off", () => {
  assert.equal(run(toggleTaskList, "- a‸"), "- [ ] a‸");
  assert.equal(run(toggleTaskList, "a‸"), "- [ ] a‸");
  assert.equal(run(toggleTaskList, "- [x] a‸"), "a‸");
  assert.equal(run(toggleBulletList, "* [ ] a‸"), "* a‸");
});

test("quote adds and removes a level", () => {
  assert.equal(run(toggleQuote, "«a\n\nb»"), "> «a\n>\n> b»");
  assert.equal(run(toggleQuote, "«> a\n> b»"), "«a\nb»");
  assert.equal(run(toggleQuote, "> > a‸"), "> a‸");
});

test("hr is padded so it cannot form a setext heading", () => {
  assert.equal(run(insertHorizontalRule, "text‸"), "text\n\n---\n‸");
  assert.equal(run(insertHorizontalRule, "a\n‸\nb"), "a\n\n---\n‸\nb");
  assert.equal(run(insertHorizontalRule, "‸"), "---\n‸");
});

test("code block: empty, wrapping and changing language", () => {
  assert.equal(run(insertCodeBlock("ts"), "‸"), "```ts\n‸\n```\n");
  assert.equal(run(insertCodeBlock("py"), "«x = 1\ny = 2»"), "```py\n«x = 1\ny = 2»\n```");
  const inside = "```js\nlet ‸a\n```";
  assert.equal(codeBlockLanguage(stateOf(inside)), "js");
  assert.equal(run(insertCodeBlock("rust"), inside), "```rust\nlet ‸a\n```");
  assert.equal(codeBlockLanguage(stateOf("plain‸")), null);
});

test("table is aligned with the first header cell selected", () => {
  assert.equal(
    run(insertTable(3, 2), "‸"),
    "| «Column 1» | Column 2 |\n| -------- | -------- |\n|          |          |\n|          |          |\n",
  );
  assert.equal(run(insertTable(1, 1), "p‸"), "p\n\n| «Column 1» |\n| -------- |\n");
});

test("mermaid and math templates", () => {
  const mermaid = run(insertMermaid, "‸")!;
  assert.ok(mermaid.startsWith("```mermaid\n«flowchart TD"));
  assert.equal(run(insertMath(false), "a ‸"), "a $«E = mc^2»$");
  assert.equal(run(insertMath(false), "«x^2»"), "$«x^2»$");
  assert.equal(run(insertMath(true), "‸"), "$$\n«\\int_0^1 x^2 \\, dx»\n$$\n");
});

test("list indent nests under the item above and restarts numbering", () => {
  assert.equal(run(indentListItem, "- a\n- b‸"), "- a\n  - b‸");
  assert.equal(run(indentListItem, "1. a\n2. b‸"), "1. a\n   1. b‸");
  assert.equal(run(indentListItem, "plain‸"), null);
  assert.equal(run(outdentListItem, "- a\n  - b‸"), "- a\n- b‸");
  assert.equal(run(outdentListItem, "- a‸"), null);
});

test("formatState reports the markup around the cursor", () => {
  const s = formatState(stateOf("## a **b‸** c"));
  assert.equal(s.heading, 2);
  assert.equal(s.bold, true);
  assert.equal(s.italic, false);
  const t = formatState(stateOf("> - [ ] [li‸nk](x)"));
  assert.equal(t.list, "task");
  assert.equal(t.quote, true);
  assert.equal(t.link, true);
  assert.equal(formatState(stateOf("```go\n**a‸**\n```")).bold, false);
});

test("multiple cursors each get bold", () => {
  let state = stateOf("one two", EditorState.allowMultipleSelections.of(true));
  state = state.update({ selection: EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)]) }).state;
  toggleBold({ state, dispatch: (tr) => (state = tr.state) });
  assert.equal(state.doc.toString(), "**one** **two**");
});
