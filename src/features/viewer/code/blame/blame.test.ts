import test from "node:test";
import assert from "node:assert/strict";
import { EditorState, Text } from "@codemirror/state";
import type { GitBlameCommit, GitBlameHunk } from "@/types";
import {
  AGE_TIERS,
  AUTHOR_COVERAGE,
  AUTHOR_MIN_COLS,
  CELL_LEFT_COLS,
  CELL_RIGHT_COLS,
  COLUMN_GAP_COLS,
  DATE_LABEL_CHARS,
  ageTiers,
  authorColumnCh,
  blameWidthCh,
  displayCols,
  formatBlameDate,
  formatBlameTime,
  truncateAuthor,
  visualBlocks,
  weightedQuantile,
} from "./model";
import { NONE, UNSAVED, buildLineMap, mapLineMap } from "./lineMap";
import { KEY_UNCOMMITTED, blameData, blockAround, emptyLabels, lineKey, lineOrigin, type BlameValue } from "./state";

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0).getTime();
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + " != " + expected);

test("gutter dates: one fixed numeric yyyy/mm/dd format for both languages", () => {
  const now = at(2026, 11, 26);
  assert.equal(formatBlameDate(at(2026, 11, 3), now, "zh"), "2026/11/03");
  assert.equal(formatBlameDate(at(2026, 11, 3), now, "en"), "2026/11/03");
  assert.equal(formatBlameDate(at(2026, 1, 1, 0), now, "zh"), "2026/01/01");
  assert.equal(formatBlameDate(at(2023, 5, 20), now, "zh"), "2023/05/20");
  assert.equal(formatBlameDate(at(2023, 5, 20), now, "en"), "2023/05/20");
  assert.equal(formatBlameDate(at(2025, 12, 31, 23), now, "en"), "2025/12/31");
  // Same width in every row and every year: no date column wider than its text.
  for (const time of [at(2026, 11, 3), at(2023, 5, 20), at(2025, 12, 31, 23)]) {
    assert.equal(formatBlameDate(time, now, "zh").length, DATE_LABEL_CHARS);
  }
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
  assert.equal(truncateAuthor("Mira Chen", 14), "Mira Chen");
  const long = truncateAuthor("Alexandria Montgomery-Whitfield", 14);
  assert.ok(long.endsWith("…"));
  assert.ok(displayCols(long) <= 14);
  assert.equal(truncateAuthor("李明", 14), "李明");
  const wide = truncateAuthor("欧阳司马上官诸葛东方慕容", 14);
  assert.ok(displayCols(wide) <= 14 && wide.endsWith("…"));
  assert.equal(truncateAuthor("   ", 14), "?");
  // The cell cap is the file p80; truncation starts there, not at a fixed 14.
  assert.equal(truncateAuthor("dingkaipei", 10), "dingkaipei");
  assert.equal(truncateAuthor("luohq-bytedance", 10), "luohq-byt…");
});

test("author column is the line-weighted p80, not the longest name", () => {
  const authors = [
    { cols: 3, lines: 60 },
    { cols: 9, lines: 30 },
    { cols: 15, lines: 10 },
  ];
  // 90% of the lines are at most 9 columns wide: that is the column.
  assert.equal(weightedQuantile(authors, AUTHOR_COVERAGE), 9);
  assert.equal(weightedQuantile(authors, 0.5), 3);
  assert.equal(weightedQuantile(authors, 1), 15);
  assert.equal(weightedQuantile([], 0.8), 0);
  assert.equal(weightedQuantile([{ cols: 4, lines: 0 }, { cols: 7, lines: 2 }], 0.8), 7);
});

test("short names do not reserve a whole author column", () => {
  const leftCh = 1.35; // 3px age bar + 0.9ch breathing, at ~7px/ch
  const shortNames = weightedQuantile([{ cols: 3, lines: 80 }, { cols: 15, lines: 20 }], AUTHOR_COVERAGE);
  assert.equal(shortNames, 3);
  const tight = blameWidthCh({ dateCh: 8.6, authorCh: shortNames, leftCh });
  near(tight, blameWidthCh({ dateCh: 8.6, authorCh: 3, leftCh }));
  const withLongest = blameWidthCh({ dateCh: 8.6, authorCh: 15, leftCh });
  assert.ok(withLongest - tight >= 10);
  // The tail is one small breathing space: author text ends <= 1ch before the
  // line numbers on rows that fill the p80 column.
  near(tight - (leftCh + 8.6 + COLUMN_GAP_COLS + 3), CELL_RIGHT_COLS);
});

test("author column: p80 name, but never below AUTHOR_MIN_COLS columns", () => {
  // Names shorter than the floor leave the p80 column as it was.
  assert.equal(authorColumnCh(6, [4, 3]), 6);
  // A long name widens the column to its AUTHOR_MIN_COLS prefix, not further.
  const prefix = authorColumnCh(6, [4, 10.5]);
  assert.equal(prefix, 10.5);
  // No authors (a file that is all status lines): the p80 stands on its own.
  assert.equal(authorColumnCh(7.5, []), 7.5);
  // The floor is measured as display columns of the name, CJK counting two.
  assert.equal(displayCols(truncateAuthor("Alexandria Montgomery-Whitfield", AUTHOR_MIN_COLS)), AUTHOR_MIN_COLS - 1);
  assert.equal(truncateAuthor("jiangsirui", AUTHOR_MIN_COLS), "jiangsirui");
});

test("gutter width: date column + gap + author column + a small tail", () => {
  const leftCh = 1.35;
  const width = blameWidthCh({ dateCh: 8.6, authorCh: 9.4, leftCh, statusCh: 10 });
  near(width, leftCh + 8.6 + COLUMN_GAP_COLS + 9.4 + CELL_RIGHT_COLS);
  // A wider date only counts once; the date column is the measured one.
  const widerDate = blameWidthCh({ dateCh: 9.4, authorCh: 9.4, leftCh });
  near(widerDate - width, 9.4 - 8.6);
  // Status text can be wider than the date+author line: it takes the width.
  const status = blameWidthCh({ dateCh: 8.6, authorCh: 3, leftCh, statusCh: 14 });
  assert.equal(status, leftCh + 14 + CELL_RIGHT_COLS);
  // Defaults are the CSS paddings of blame.css.
  const defaults = blameWidthCh({ dateCh: 8.6, authorCh: 9 });
  near(defaults, CELL_LEFT_COLS + 8.6 + COLUMN_GAP_COLS + 9 + CELL_RIGHT_COLS);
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
