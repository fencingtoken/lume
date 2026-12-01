import { test } from "node:test";
import assert from "node:assert/strict";
import { runClasses, runEdges } from "./gutterRuns";

test("adjacent lines of one kind join; the ends of the run stay open", () => {
  const kinds = new Map<number, string>([
    [10, "added"],
    [11, "added"],
    [12, "added"],
    [20, "added"],
  ]);
  const edges = runEdges(kinds, () => true);
  assert.deepEqual(edges.get(10), { up: false, down: true });
  assert.deepEqual(edges.get(11), { up: true, down: true });
  assert.deepEqual(edges.get(12), { up: true, down: false });
  assert.deepEqual(edges.get(20), { up: false, down: false }, "a single line is its own run");
});

test("a change of kind breaks the bar, and markers that draw no bar never join", () => {
  const kinds = new Map<number, string>([
    [1, "added"],
    [2, "modified"],
    [3, "modified"],
    [4, "deleted"],
    [5, "deleted"],
  ]);
  const edges = runEdges(kinds, (kind) => kind !== "deleted");
  assert.deepEqual(edges.get(1), { up: false, down: false });
  assert.deepEqual(edges.get(2), { up: false, down: true });
  assert.deepEqual(edges.get(3), { up: true, down: false });
  assert.deepEqual(edges.get(4), { up: false, down: false });
  assert.deepEqual(edges.get(5), { up: false, down: false });
});

test("classes name only the joined sides", () => {
  assert.equal(runClasses(false, false), "");
  assert.equal(runClasses(true, false), " is-join-up");
  assert.equal(runClasses(true, true), " is-join-up is-join-down");
});
