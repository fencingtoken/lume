import test from "node:test";
import assert from "node:assert/strict";
import { deleteMarkupBackward } from "@codemirror/lang-markdown";
import { run, stateOf } from "./testUtil.test-util";
import { toggleBold } from "./commands";
import { continueMarkup, markdownEditing } from "./editing";
import { placeholdersFor } from "./placeholders";

// markdownEditing() binds these lang-markdown commands to Enter/Backspace;
// the tests pin the behaviour the toolbar's users rely on.
test("Enter continues bullets, numbers, tasks and quotes", () => {
  assert.equal(run(continueMarkup, "- a‸"), "- a\n- ‸");
  assert.equal(run(continueMarkup, "1. a‸"), "1. a\n2. ‸");
  assert.equal(run(continueMarkup, "- [x] a‸"), "- [x] a\n- [ ] ‸");
  assert.equal(run(continueMarkup, "> a‸"), "> a\n> ‸");
});

test("Enter on an empty item exits the list", () => {
  assert.equal(run(continueMarkup, "- a\n- ‸"), "- a\n‸");
});

test("Backspace after a bare marker removes markup", () => {
  assert.equal(run(deleteMarkupBackward, "- a\n- ‸"), "- a\n  ‸");
});

test("placeholders come from the extension options", () => {
  const state = stateOf("‸", markdownEditing({ placeholders: { bold: "粗" } }));
  assert.equal(run(toggleBold, state), "**«粗»**");
});

test("placeholdersFor reads the mdToolbar.ph keys", () => {
  const table = placeholdersFor(((key: string) => "<" + key + ">") as never);
  assert.equal(table.bold, "<mdToolbar.ph.bold>");
  assert.equal(table.tableColumn, "<mdToolbar.ph.tableColumn>");
});
