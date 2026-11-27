import { test } from "node:test";
import assert from "node:assert/strict";
import { ChangeSet, EditorSelection, Text } from "@codemirror/state";
import { mapReloadSelection, rememberReloadBase, takeReloadPlan } from "./useChangeHighlight";

/** The case an outside edit removes the line the reader's cursor sits on. */
test("a deleted cursor lands at the start of the change that removed it", () => {
  const doc = Text.of(["let value = 1;", "keep this line", "tail"]);
  const length = doc.length;
  // Remove the mid line (its newline too), as an outside edit would.
  const from = doc.line(2).from;
  const to = doc.line(3).from;
  const changes = ChangeSet.of({ from, to, insert: "" }, length);
  const tail = doc.line(3);
  const selection = EditorSelection.create(
    [
      EditorSelection.range(from + 4, from + 4), // cursor inside the removed line
      EditorSelection.range(tail.from + 1, tail.from + 3), // selection after it
    ],
    0,
  );
  const mapped = mapReloadSelection(selection, changes, length - (to - from));
  // The cursor collapses to the start of the deleted region (the reader stays
  // where the removed text began); the later selection moves up with the tail.
  assert.deepEqual(
    mapped.ranges.map((range) => [range.anchor, range.head]),
    [
      [from, from],
      [tail.from + 1 - (to - from), tail.from + 3 - (to - from)],
    ],
  );
  assert.equal(mapped.mainIndex, 0);
});

test("a reload plan maps the selection through the external diff", () => {
  const oldDoc = Text.of(["header", "line with cursor", "footer"]);
  const cursorLine = oldDoc.line(2);
  const selection = EditorSelection.create([EditorSelection.range(cursorLine.from + 3, cursorLine.from + 8)], 0);
  rememberReloadBase("unit-reload:file", { doc: oldDoc, scroll: null, selection, token: 0 });
  // An outside tool deletes the line the cursor sits on and appends a new one.
  const newDoc = Text.of(["header", "footer", "outside"]);
  const plan = takeReloadPlan("unit-reload:file", 1, newDoc, false);
  assert.ok(plan);
  assert.ok(plan.hunks && plan.hunks.length > 0, "the deletion should be marked");
  const from = newDoc.line(2).from; // where the cursor's line used to start
  assert.deepEqual(
    plan.selection?.ranges.map((range) => [range.anchor, range.head]),
    [
      [from, from],
    ],
  );
});

test("without a change set a reload selection is clamped to the new length", () => {
  const selection = EditorSelection.create([EditorSelection.range(40, 90)], 0);
  const mapped = mapReloadSelection(selection, null, 25);
  assert.deepEqual(
    mapped.ranges.map((range) => [range.anchor, range.head]),
    [
      [25, 25],
    ],
  );
});

/** An empty range created from one position carries head: undefined at runtime. */
test("a cursor-only range read from a hand-built selection stays a cursor", () => {
  const changes = ChangeSet.of({ from: 5, to: 10, insert: "" }, 20);
  // The public type requires a head, but CodeMirror stores an omitted one as
  // undefined at runtime; that is exactly the shape a hand-built range has.
  const selection = EditorSelection.create([EditorSelection.range(7, undefined as unknown as number)], 0);
  const mapped = mapReloadSelection(selection, changes, 15);
  const [range] = mapped.ranges;
  assert.equal(range.anchor, 5);
  assert.equal(range.head, 5, "an undefined head must not produce a longer range");
});
