import test from "node:test";
import assert from "node:assert/strict";
import { Text } from "@codemirror/state";
import { changeSetFromHunks, diffLineHunks, reloadDiff, CHANGE_HIGHLIGHT_LINE_CAP } from "./changeDiff";

const doc = (lines: string[]) => Text.of(lines);

function roundTrip(a: string[], b: string[]) {
  const oldDoc = doc(a);
  const newDoc = doc(b);
  const { hunks } = diffLineHunks(oldDoc, newDoc);
  const changes = changeSetFromHunks(oldDoc, newDoc, hunks);
  assert.equal(changes.apply(oldDoc).toString(), newDoc.toString());
  return hunks;
}

test("equal texts produce no hunks", () => {
  assert.equal(reloadDiff(doc(["a", "b"]), doc(["a", "b"])), null);
});

test("modified, added and deleted lines become minimal hunks", () => {
  assert.deepEqual(roundTrip(["a", "b", "c"], ["a", "B", "c"]), [{ oldFrom: 1, oldTo: 2, newFrom: 1, newTo: 2 }]);
  assert.deepEqual(roundTrip(["a", "c"], ["a", "b", "c"]), [{ oldFrom: 1, oldTo: 1, newFrom: 1, newTo: 2 }]);
  assert.deepEqual(roundTrip(["a", "b", "c"], ["a", "c"]), [{ oldFrom: 1, oldTo: 2, newFrom: 1, newTo: 1 }]);
  assert.deepEqual(roundTrip(["a"], ["a", "b"]), [{ oldFrom: 1, oldTo: 1, newFrom: 1, newTo: 2 }]);
  assert.deepEqual(roundTrip(["a", "b"], ["a"]), [{ oldFrom: 1, oldTo: 2, newFrom: 1, newTo: 1 }]);
  assert.deepEqual(roundTrip(["x", "a"], ["a"]), [{ oldFrom: 0, oldTo: 1, newFrom: 0, newTo: 0 }]);
});

test("separate edits stay separate and the change set round-trips", () => {
  const a = Array.from({ length: 200 }, (_, i) => "line " + i);
  const b = a.slice();
  b[10] = "changed 10";
  b.splice(50, 0, "inserted A", "inserted B");
  b.splice(120, 3);
  b[198] = "tail";
  const hunks = roundTrip(a, b);
  assert.equal(hunks.length, 4);
  assert.deepEqual(hunks[0], { oldFrom: 10, oldTo: 11, newFrom: 10, newTo: 11 });
  assert.deepEqual(hunks[1], { oldFrom: 50, oldTo: 50, newFrom: 50, newTo: 52 });
});

test("random edits always round-trip", () => {
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let round = 0; round < 200; round += 1) {
    const a = Array.from({ length: 1 + rand(30) }, () => "l" + rand(8));
    const b = a.filter(() => rand(4) !== 0).map((line) => (rand(5) === 0 ? "m" + rand(8) : line));
    if (rand(3) === 0) b.splice(rand(b.length + 1), 0, "n" + rand(5));
    if (b.length === 0) b.push("");
    roundTrip(a, b);
  }
});

test("scroll positions map through the reload", () => {
  const a = Array.from({ length: 100 }, (_, i) => "row " + i);
  const b = ["new 1", "new 2", "new 3", ...a];
  const result = reloadDiff(doc(a), doc(b));
  assert.ok(result?.changes);
  const oldPos = doc(a).line(41).from;
  assert.equal(doc(b).lineAt(result.changes.mapPos(oldPos)).number, 44);
});

test("huge rewrites are not highlighted but still map", () => {
  const n = CHANGE_HIGHLIGHT_LINE_CAP + 10;
  const a = Array.from({ length: n }, (_, i) => "a" + i);
  const b = Array.from({ length: n }, (_, i) => "b" + i);
  const result = reloadDiff(doc(a), doc(b));
  assert.equal(result?.hunks, null);
  assert.ok(result?.changes);
});
