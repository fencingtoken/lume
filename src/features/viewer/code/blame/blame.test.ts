import test from "node:test";
import assert from "node:assert/strict";
import { EditorState, Text } from "@codemirror/state";
import type { GitBlameCommit, GitBlameHunk } from "@/types";
import {
  AGE_TIERS,
  AUTHOR_MAX_COLS,
  ageTiers,
  blameWidthCh,
  dateColumnCh,
  displayCols,
  formatBlameDate,
  formatBlameTime,
  truncateAuthor,
  visualBlocks,
} from "./model";
import { NONE, UNSAVED, buildLineMap, mapLineMap } from "./lineMap";
import { KEY_UNCOMMITTED, blameData, blockAround, emptyLabels, lineKey, lineOrigin, type BlameValue } from "./state";

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0).getTime();

test("short dates: day and month this year, month and year before", () => {
  const now = at(2026, 11, 26);
  assert.equal(formatBlameDate(at(2026, 11, 3), now, "zh"), "11月3日");
  assert.equal(formatBlameDate(at(2026, 11, 3), now, "en"), "Nov 3");
  assert.equal(formatBlameDate(at(2026, 1, 1, 0), now, "zh"), "1月1日");
  assert.equal(formatBlameDate(at(2023, 5, 20), now, "zh"), "2023年5月");
  assert.equal(formatBlameDate(at(2023, 5, 20), now, "en"), "May 2023");
  assert.equal(formatBlameDate(at(2025, 12, 31, 23), now, "en"), "Dec 2025");
});

test("full time for the card", () => {
  const time = new Date(2026, 10, 3, 9, 5).getTime();
  assert.equal(formatBlameTime(time, "zh"), "2026年11月3日 09:05");
  assert.equal(formatBlameTime(time, "en"), "Nov 3, 2026, 09:05");
});

test("age tiers: newest is the top tier, ranks spread evenly", () => {
  assert.deepEqual(ageTiers([5, 1, 3, 2, 4]), [4, 0, 2, 1, 3]);
  assert.deepEqual(ageTiers([7]), [AGE_TIERS - 1]);
  assert.deepEqual(ageTiers([10, 10, 20]), [0, 0, 4]);
  // One ancient commit does not squeeze every other commit into one tier.
  const tiers = ageTiers([1, 1_000_000, 1_000_001, 1_000_002, 1_000_003]);
  assert.deepEqual(tiers, [0, 1, 2, 3, 4]);
  const many = ageTiers(Array.from({ length: 40 }, (_, i) => i));
  assert.equal(Math.min(...many), 0);
  assert.equal(Math.max(...many), 4);
});

test("author names are cut by display width with an ellipsis", () => {
  assert.equal(truncateAuthor("Mira Chen"), "Mira Chen");
  const long = truncateAuthor("Alexandria Montgomery-Whitfield");
  assert.ok(long.endsWith("…"));
  assert.ok(displayCols(long) <= AUTHOR_MAX_COLS);
  assert.equal(truncateAuthor("李明"), "李明");
  const wide = truncateAuthor("欧阳司马上官诸葛东方慕容");
  assert.ok(displayCols(wide) <= AUTHOR_MAX_COLS && wide.endsWith("…"));
  assert.equal(truncateAuthor("   "), "?");
});

test("gutter width follows the longest date and author and stays capped", () => {
  const short = blameWidthCh(["11月3日"], ["Li"], ["未提交", "未保存"]);
  const long = blameWidthCh(["11月3日"], ["Alexandria Montgomery-Whitfield", "Li"], ["Uncommitted"]);
  assert.ok(long > short);
  // Names past the cap share one width; CSS cuts them with an ellipsis.
  assert.equal(long, blameWidthCh(["11月3日"], ["A very very very very long name indeed"], []));
  assert.equal(long - short, AUTHOR_MAX_COLS - 4);
  // A wider date column ("2023年10月") widens the gutter by the difference.
  const older = blameWidthCh(["11月3日", "2023年10月"], ["Li"], []);
  assert.equal(older - short, dateColumnCh(["2023年10月"]) - dateColumnCh(["11月3日"]));
  assert.equal(dateColumnCh(["2023年10月", "May 2023"]), displayCols("2023年10月"));
});

test("visual blocks merge consecutive lines with one key", () => {
  assert.deepEqual(visualBlocks([0, 0, 1, 1, 1, -1, 0]), [
    { startLine: 1, endLine: 2, key: 0 },
    { startLine: 3, endLine: 5, key: 1 },
    { startLine: 6, endLine: 6, key: -1 },
    { startLine: 7, endLine: 7, key: 0 },
  ]);
  assert.deepEqual(visualBlocks([]), []);
});

const commit = (oid: string, author: string, time: number): GitBlameCommit => ({
  oid,
  shortOid: oid.slice(0, 7),
  author,
  authorEmail: author + "@x",
  time,
  summary: "s " + oid,
  message: "s " + oid,
  parents: ["p"],
  isBoundary: false,
});

const hunk = (startLine: number, endLine: number, c: string | null, origStartLine = startLine): GitBlameHunk => ({
  startLine,
  endLine,
  commit: c,
  origPath: "a.ts",
  origStartLine,
});

function valueFor(hunks: GitBlameHunk[], commits: Record<string, GitBlameCommit>, lines: number): BlameValue {
  const data = blameData(hunks, commits, { partial: false, relPath: "a.ts", rev: null }, "en", at(2026, 11, 26));
  return { enabled: true, loading: false, data, map: buildLineMap(hunks, lines), widthCh: 20, labels: emptyLabels() };
}

const COMMITS = {
  aaa: commit("aaaaaaa1", "Ann", 100),
  bbb: commit("bbbbbbb2", "Bob", 200),
};

test("hunks of one commit with a gap in their original lines show as one block", () => {
  const commits = { aaaaaaa1: COMMITS.aaa, bbbbbbb2: COMMITS.bbb };
  // Lines 1-2 and 3-4 come from the same commit but were not adjacent there.
  const hunks = [hunk(1, 2, "aaaaaaa1", 10), hunk(3, 4, "aaaaaaa1", 30), hunk(5, 5, "bbbbbbb2"), hunk(6, 6, null)];
  const value = valueFor(hunks, commits, 7);
  const doc = Text.of(["1", "2", "3", "4", "5", "6", ""]);
  assert.deepEqual(blockAround(value, doc, 3), { from: 1, to: 4, key: lineKey(value, 1) });
  assert.equal(lineKey(value, 6), KEY_UNCOMMITTED);
  assert.equal(lineKey(value, 7), NONE);
  // Original lines stay exact inside each hunk.
  assert.equal(lineOrigin(value, 2)?.origLine, 11);
  assert.equal(lineOrigin(value, 4)?.origLine, 31);
  assert.equal(lineOrigin(value, 6), null);
  // Tiers: Bob's commit is newer.
  const slots = value.data!.slots;
  assert.ok(slots.find((s) => s.commit.author === "Bob")!.tier > slots.find((s) => s.commit.author === "Ann")!.tier);
});

function edit(lines: string[], spec: { from: number; to?: number; insert?: string }) {
  const state = EditorState.create({ doc: lines.join("\n") });
  const transaction = state.update({ changes: spec });
  const map = buildLineMap([hunk(1, lines.length, "c")], lines.length);
  const next = mapLineMap(map, transaction.changes, state.doc, transaction.newDoc);
  return { owner: Array.from(next.owner), saved: Array.from(next.saved), doc: transaction.newDoc };
}

test("line map: typing inside a line marks only that line unsaved", () => {
  const result = edit(["aa", "bb", "cc"], { from: 4, insert: "X" });
  assert.deepEqual(result.owner, [0, UNSAVED, 0]);
  assert.deepEqual(result.saved, [1, 0, 3]);
});

test("line map: Enter at the end of a line keeps it and adds an unsaved line", () => {
  const result = edit(["aa", "bb", "cc"], { from: 2, insert: "\nnew" });
  assert.deepEqual(result.owner, [0, UNSAVED, 0, 0]);
  assert.deepEqual(result.saved, [1, 0, 2, 3]);
});

test("line map: lines inserted before a line start push it down", () => {
  const result = edit(["aa", "bb", "cc"], { from: 3, insert: "x\ny\n" });
  assert.deepEqual(result.owner, [0, UNSAVED, UNSAVED, 0, 0]);
  assert.deepEqual(result.saved, [1, 0, 0, 2, 3]);
});

test("line map: deleting whole lines keeps the rest attributed", () => {
  // Delete "\nbb" (end of line 1 to end of line 2).
  const after = edit(["aa", "bb", "cc"], { from: 2, to: 5 });
  assert.deepEqual(after.owner, [0, 0]);
  assert.deepEqual(after.saved, [1, 3]);
  // Delete "bb\n" (start of line 2 to start of line 3).
  const before = edit(["aa", "bb", "cc"], { from: 3, to: 6 });
  assert.deepEqual(before.saved, [1, 3]);
});

test("line map: a replacement across lines makes the result unsaved", () => {
  const result = edit(["aa", "bb", "cc", "dd"], { from: 4, to: 7, insert: "Z" });
  assert.deepEqual(result.owner, [0, UNSAVED, 0]);
  assert.deepEqual(result.saved, [1, 0, 4]);
});

test("line map: several changes in one transaction", () => {
  const state = EditorState.create({ doc: ["aa", "bb", "cc", "dd"].join("\n") });
  const transaction = state.update({ changes: [{ from: 0, insert: "X" }, { from: 11, insert: "\nnew" }] });
  const map = buildLineMap([hunk(1, 4, "c")], 4);
  const next = mapLineMap(map, transaction.changes, state.doc, transaction.newDoc);
  assert.deepEqual(Array.from(next.owner), [UNSAVED, 0, 0, 0, UNSAVED]);
  assert.deepEqual(Array.from(next.saved), [0, 2, 3, 4, 0]);
});

test("line map: mapping keeps origin lines exact for the moved lines", () => {
  const hunks = [hunk(1, 3, "aaaaaaa1", 20)];
  const value = valueFor(hunks, { aaaaaaa1: COMMITS.aaa }, 3);
  const state = EditorState.create({ doc: "a\nb\nc" });
  const transaction = state.update({ changes: { from: 0, insert: "new\n" } });
  const moved: BlameValue = { ...value, map: mapLineMap(value.map!, transaction.changes, state.doc, transaction.newDoc) };
  assert.equal(lineKey(moved, 1), UNSAVED);
  assert.equal(lineOrigin(moved, 2)?.origLine, 20);
  assert.equal(lineOrigin(moved, 4)?.origLine, 22);
});
