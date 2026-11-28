import { test } from "node:test";
import assert from "node:assert/strict";
import { whitespaceInsensitiveDiff, type DiffChange } from "./diffModel";

/** Tiny reference diff: common prefix/suffix, one change in the middle. */
function naive(a: string, b: string): DiffChange[] {
  if (a === b) return [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  return [{ fromA: start, toA: endA, fromB: start, toB: endB }];
}

const make = (fromA: number, toA: number, fromB: number, toB: number): DiffChange => ({ fromA, toA, fromB, toB });

test("whitespace-only edits disappear", () => {
  const a = "function f() {\n  return 1;\n}\n";
  const b = "function f() {\n      return 1;   \n}\n";
  assert.deepEqual(whitespaceInsensitiveDiff(a, b, naive, make), []);
});

test("a real edit next to re-indented lines keeps only the real edit", () => {
  const a = "if (x) {\nfoo();\n}\nbar();\n";
  const b = "if (x) {\n  foo();\n}\nbaz();\n";
  const changes = whitespaceInsensitiveDiff(a, b, naive, make);
  assert.equal(changes.length, 1);
  const [change] = changes;
  // The change sits inside the last line on both sides, at real offsets.
  assert.equal(a.slice(change.fromA, change.toA), "r");
  assert.equal(b.slice(change.fromB, change.toB), "z");
  assert.ok(change.fromA >= a.indexOf("bar"));
  assert.ok(change.fromB >= b.indexOf("baz"));
});

test("added lines and a missing final newline map to real offsets", () => {
  const a = "one\ntwo";
  const b = "one\n  new\ntwo";
  const [change] = whitespaceInsensitiveDiff(a, b, naive, make);
  assert.equal(a.slice(change.fromA, change.toA), "");
  assert.equal(b.slice(change.fromB, change.toB), "  new\n");
});
