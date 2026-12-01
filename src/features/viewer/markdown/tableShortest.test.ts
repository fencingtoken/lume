import { test } from "node:test";
import assert from "node:assert/strict";
import { shortestTable, widthForLines } from "./tableShortest";
import { countLines } from "./textMetrics";

/** Cell units from a plain string, one unit per character, 10px each. */
const cell = (text: string, padX = 0) => ({ units: Array.from(text, () => 10), padX });

const grid = [
  [cell("aaa"), cell("aaaaaaaaaaaa"), cell("aaaaa")],
  [cell("aa"), cell("aaaaaaaaaa"), cell("aaa")],
  [cell("aaa"), cell("aaaaaaaaaaaaaa"), cell("aaaa")],
];

/** Height (in lines) the widths actually produce, measured the same way. */
function heightOf(rows: ReturnType<typeof cell>[][], widths: number[]): number {
  return rows.reduce((sum, row) => {
    let tallest = 1;
    row.forEach((value, column) => {
      const width = widths[column] - value.padX;
      let used = 0;
      let lines = 1;
      for (const unit of value.units) {
        if (used > 0 && used + unit > width) {
          lines += 1;
          used = unit;
          continue;
        }
        used += unit;
      }
      tallest = Math.max(tallest, lines);
    });
    return sum + tallest;
  }, 0);
}

test("column width for a line budget never exceeds it", () => {
  const value = cell("aaaaaaaaaa");
  for (const lines of [1, 2, 3]) {
    const width = widthForLines(value, lines);
    assert.ok(heightOf([[value]], [width]) <= lines, "lines " + lines + " needs " + width);
  }
});

test("finds the shortest layout for a small table", () => {
  const found = shortestTable(grid, 300);
  assert.ok(found, "no layout");
  assert.equal(found.widths.reduce((a, b) => a + b, 0), 300);
  const height = heightOf(grid, found.widths);
  assert.ok(height <= found.lines, "measured " + height + " lines vs planned " + found.lines);
  // Beats an even split, which is what a naive layout does.
  const even = heightOf(grid, [100, 100, 100]);
  assert.ok(height < even, "shortest " + height + " is not better than even " + even);
});

test("respects column floors", () => {
  const found = shortestTable(grid, 340, [120, 0, 0]);
  assert.ok(found);
  assert.ok(found.widths[0] >= 120, "floor ignored: " + JSON.stringify(found.widths));
  assert.equal(found.widths.reduce((a, b) => a + b, 0), 340);
});

test("gives up when the floors alone do not fit", () => {
  assert.equal(shortestTable(grid, 50, [100, 100, 100]), null);
});

test("a table that fits on one line keeps one line per row", () => {
  const wide = [[cell("a"), cell("bb")], [cell("c"), cell("dd")]];
  const found = shortestTable(wide, 200);
  assert.ok(found);
  assert.equal(found.lines, 2);
});
test("whitespace hangs at a line end and never starts a line", () => {
  // "aaaa bbbb": words of 40px around a 10px space.
  const units = [40, 10, 40];
  const spaces = [false, true, false];
  assert.equal(countLines(units, 90, spaces), 1, "both words and the space fit exactly");
  assert.equal(countLines(units, 40, spaces), 2, "the space hangs after the first word");
  assert.equal(countLines(units, 45, spaces), 2);
  assert.equal(widthForLines({ units, spaces, padX: 0 }, 2), 40);
  assert.equal(widthForLines({ units, spaces, padX: 0 }, 1), 90);
});

test("a column is never planned narrower than its widest word", () => {
  assert.equal(widthForLines({ units: [120], padX: 10 }, 1), 130);
  assert.equal(widthForLines({ units: [120, 10], padX: 0 }, 2), 120);
});

test("a unit wider than the box still takes one line", () => {
  assert.equal(countLines([120], 50), 1);
  assert.equal(countLines([120, 10], 50), 2);
});