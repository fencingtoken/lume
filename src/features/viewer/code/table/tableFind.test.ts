import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseTabularText } from "./tableData";
import { HEADER_ROW, buildTableFindIndex, findTableMatches, revealRowTop } from "./tableFind";

const plain = { caseSensitive: false, wholeWord: false, regexp: false };

function indexFor(csv: string) {
  const model = parseTabularText(csv, "csv");
  return buildTableFindIndex(model.headers, model.rows);
}

describe("tableFind", () => {
  it("finds matches in headers and in rows far past any rendered window", () => {
    const lines = ["name,note"];
    for (let i = 0; i < 5000; i += 1) lines.push("row" + i + "," + (i === 4321 ? "needle here" : "x"));
    const index = indexFor(lines.join("\n") + "\n");
    const hits = findTableMatches(index, "needle", plain).matches;
    assert.deepEqual(hits, [{ row: 4321, col: 1, start: 0, end: 6 }]);
    const head = findTableMatches(index, "NOTE", plain).matches;
    assert.deepEqual(head, [{ row: HEADER_ROW, col: 1, start: 0, end: 4 }]);
  });

  it("reports offsets inside the cell and keeps display order", () => {
    const index = indexFor("a,b\nfoo-bar,bar\nbar,zz\n");
    const hits = findTableMatches(index, "bar", plain).matches;
    assert.deepEqual(
      hits.map((m) => [m.row, m.col, m.start, m.end]),
      [
        [0, 0, 4, 7],
        [0, 1, 0, 3],
        [1, 0, 0, 3],
      ],
    );
  });

  it("never matches across a cell edge", () => {
    const index = indexFor("a,b\nab,cd\n");
    assert.equal(findTableMatches(index, "bc", plain).matches.length, 0);
    const regexp = findTableMatches(index, "b.c", { ...plain, regexp: true }).matches;
    assert.equal(regexp.length, 0);
    const across = findTableMatches(index, "b\\nc", { ...plain, regexp: true }).matches;
    assert.equal(across.length, 0, "a regexp spanning the separator is dropped");
  });

  it("treats cell edges as word boundaries and honours case and invalid regexps", () => {
    const index = indexFor("k,v\ncat,Cat\nconcat,x\n");
    const whole = findTableMatches(index, "cat", { ...plain, wholeWord: true }).matches;
    assert.deepEqual(whole.map((m) => [m.row, m.col]), [[0, 0], [0, 1]]);
    const cased = findTableMatches(index, "Cat", { ...plain, caseSensitive: true }).matches;
    assert.deepEqual(cased.map((m) => [m.row, m.col]), [[0, 1]]);
    const bad = findTableMatches(index, "(", { ...plain, regexp: true });
    assert.equal(bad.invalid, true);
    assert.equal(bad.matches.length, 0);
  });

  it("follows the rows it was built from (filtered or sorted order)", () => {
    const model = parseTabularText("n\nb\na\nb\n", "csv");
    const reversed = model.rows.slice().reverse();
    const hits = findTableMatches(buildTableFindIndex(model.headers, reversed), "a", plain).matches;
    assert.deepEqual(hits.map((m) => m.row), [1]);
  });

  it("returns nothing for an empty query or table", () => {
    assert.equal(findTableMatches(indexFor("a\n1\n"), "", plain).matches.length, 0);
    assert.equal(findTableMatches(buildTableFindIndex([], []), "a", plain).matches.length, 0);
  });

  it("reveals a row only when it is outside the band below the sticky header", () => {
    // 28 px rows, 28 px header, 560 px viewport: rows 0..17 fit.
    assert.equal(revealRowTop(5, 28, 28, 0, 560), null);
    const target = revealRowTop(1000, 28, 28, 0, 560);
    assert.ok(target !== null);
    const rowTop = 28 + 1000 * 28;
    assert.ok(rowTop >= target! + 28 && rowTop + 28 <= target! + 560, "row lands inside the viewport");
    assert.equal(revealRowTop(0, 28, 28, 5000, 560), 0, "clamped at the top");
  });
});
