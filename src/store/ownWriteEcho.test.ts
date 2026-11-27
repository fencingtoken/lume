import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyWatchedChange } from "./slices/fsEvents";
import {
  OWN_WRITE_MATCHED_TTL,
  OWN_WRITE_TTL,
  consumeOwnWrite,
  hasOwnWrites,
  noteOwnWrite,
  ownWritesFor,
} from "@/lib/ipc";

const w = (mtime: number, size: number) => ({ mtime, size });

test("the echo of a save is the tab's own write", () => {
  const result = classifyWatchedChange(1000, w(1000, 12), [w(1000, 12)]);
  assert.equal(result.verdict, "own");
  assert.deepEqual(result.matched, w(1000, 12));
});

test("a later external edit after a save is external (mtime or size differs)", () => {
  assert.equal(classifyWatchedChange(1000, w(1500, 12), [w(1000, 12)]).verdict, "external");
  // Same millisecond, different size: still an outside edit.
  assert.equal(classifyWatchedChange(1000, w(1000, 13), [w(1000, 12)]).verdict, "external");
});

test("no record, or a file that is gone, is external", () => {
  assert.equal(classifyWatchedChange(1000, w(1000, 12), []).verdict, "external");
  assert.equal(classifyWatchedChange(1000, null, [w(1000, 12)]).verdict, "external");
});

test("two quick saves: a probe that saw the first one is not a change", () => {
  // The tab already records the second save; the disk probe raced it.
  assert.equal(classifyWatchedChange(2000, w(1000, 12), [w(1000, 12), w(2000, 14)]).verdict, "own");
  assert.equal(classifyWatchedChange(2000, w(2000, 14), [w(1000, 12), w(2000, 14)]).verdict, "own");
});

test("a Lume write the tab does not show yet is own-stale (reload quietly)", () => {
  // Git discard, or the probe saw the newer write while the tab is older.
  assert.equal(classifyWatchedChange(500, w(1000, 12), [w(1000, 12)]).verdict, "own-stale");
  assert.equal(classifyWatchedChange(1000, w(2000, 14), [w(1000, 12), w(2000, 14)]).verdict, "own-stale");
  // Comparisons have no savedMtime: their content is always re-read.
  assert.equal(classifyWatchedChange(undefined, w(1000, 12), [w(1000, 12)]).verdict, "own-stale");
});

test("consecutive saves: the first save's probe matches even with the second recorded", () => {
  // Three writes, oldest first. A batch for save 1 while save 2 or 3 is already
  // recorded is still Lume's own: the tab shows a newer own version.
  const writes = [w(1000, 10), w(1010, 12), w(1020, 14)];
  assert.equal(classifyWatchedChange(1020, w(1000, 10), writes).verdict, "own");
  assert.equal(classifyWatchedChange(1020, w(1010, 12), writes).verdict, "own");
  assert.equal(classifyWatchedChange(1020, w(1020, 14), writes).verdict, "own");
  // The disk is an unrelated version: another program really did step in.
  assert.equal(classifyWatchedChange(1020, w(1015, 11), writes).verdict, "external");
});

test("an external edit then an immediate save: the save's own write wins", () => {
  // The outside tool wrote E; Lume overwrote it with S. The watcher probes S.
  const save = w(2000, 16);
  assert.equal(classifyWatchedChange(2000, save, [save]).verdict, "own");
  // The outside batch arrives after: disk is Lume's newer version.
  assert.equal(classifyWatchedChange(2000, save, [w(1500, 9), save]).verdict, "own");
  // If the outside write landed after the save, the tab is behind the disk.
  assert.equal(classifyWatchedChange(2000, w(2500, 7), [save]).verdict, "external");
});

test("own-write records expire, and sooner once a batch matched them", async () => {
  const path = "/tmp/unit-own-write/a.txt";
  const start = 1_000_000;
  noteOwnWrite(path, w(10, 3), start);
  assert.equal(hasOwnWrites(path, start + 1), true);
  assert.equal(hasOwnWrites(path, start + OWN_WRITE_TTL + 1), false);

  const other = "/tmp/unit-own-write/b.txt";
  const now = Date.now();
  noteOwnWrite(other, w(20, 4), now);
  assert.deepEqual((await ownWritesFor([other])).get(other), [w(20, 4)]);
  consumeOwnWrite(other, w(20, 4), now);
  assert.equal(hasOwnWrites(other, now + OWN_WRITE_MATCHED_TTL - 1), true);
  assert.equal(hasOwnWrites(other, now + OWN_WRITE_MATCHED_TTL + 1), false);
});

test("own-write records keep a few writes per path, oldest first", async () => {
  const path = "/tmp/unit-own-write/c.txt";
  const now = Date.now();
  for (let index = 1; index <= 6; index += 1) noteOwnWrite(path, w(index, index), now);
  assert.deepEqual((await ownWritesFor([path])).get(path), [w(3, 3), w(4, 4), w(5, 5), w(6, 6)]);
  // Trailing slashes and backslashes name the same file.
  assert.equal(hasOwnWrites(path + "/", now), true);
});
