import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorShift, parseRowHeight, renderIndices, rowWindow, scrollWindow, windowCovers } from "./virtualRows";

const keys = (...names: string[]) => names.map((key) => ({ key }));
const indexOf = (...names: string[]) => new Map(names.map((key, index) => [key, index] as const));

test("rowWindow overscans and snaps to blocks", () => {
  const win = rowWindow(0, 300, 30);
  assert.equal(win.start, 0);
  assert.ok(win.end >= 30, "two screens below the first");
  const scrolled = rowWindow(3000, 300, 30);
  assert.ok(scrolled.start <= 80 && scrolled.end >= 110);
  assert.equal(scrolled.start % 10, 0);
  // The tree re-renders only once the visible rows leave the window.
  assert.ok(windowCovers(scrolled, { start: 100, end: 111 }));
  assert.ok(!windowCovers(scrolled, { start: 100, end: 131 }));
});

test("anchorShift keeps the row under the top edge in place", () => {
  // Folder "a" above the viewport gains two children.
  const before = keys("a", "b", "c", "d", "e");
  assert.equal(anchorShift(before, indexOf("a", "a/1", "a/2", "b", "c", "d", "e"), 7, 90, 30), 60);
  // Toggling at or below the anchor never scrolls.
  assert.equal(anchorShift(before, indexOf("a", "b", "c", "d", "d/1", "e"), 6, 60, 30), 0);
  // Nothing scrolled: nothing to anchor.
  assert.equal(anchorShift(before, indexOf("a", "a/1", "b", "c", "d", "e"), 6, 0, 30), 0);
});

test("anchorShift falls back to the nearest surviving row", () => {
  // Reading inside a's children when a collapses: a moves to the top edge.
  const before = keys("x", "a", "a/1", "a/2", "a/3", "b");
  assert.equal(anchorShift(before, indexOf("x", "a", "b"), 3, 100, 30), 30 - 100);
});

test("anchorShift shifts by the height change of a tree above the viewport", () => {
  assert.equal(anchorShift(keys("a", "b"), indexOf("a", "a/1", "a/2", "b"), 4, 500, 30), 60);
});

test("renderIndices adds extras outside the window, ascending and unique", () => {
  assert.deepEqual(renderIndices({ start: 4, end: 7 }, 20, [15, 1, 5, 15, -1, 40]), [1, 4, 5, 6, 15]);
  assert.deepEqual(renderIndices({ start: 0, end: 50 }, 3, []), [0, 1, 2]);
});

test("parseRowHeight reads px values and falls back to 30", () => {
  assert.equal(parseRowHeight(" 34px"), 34);
  assert.equal(parseRowHeight(""), 30);
  assert.equal(parseRowHeight("auto"), 30);
});

test("scrollWindow keeps a lead in the scroll direction and flags missing on-screen rows", () => {
  const current = { start: 0, end: 60 };
  // A small scroll inside the lead keeps the window.
  assert.equal(scrollWindow(current, 300, 300, 30, 30, 1000), null);
  // The lead (1 screen + 2 steps) runs low: extend ahead, not urgent.
  const ahead = scrollWindow(current, 1200, 300, 30, 300, 1000);
  assert.ok(ahead && !ahead.urgent && ahead.window.end >= 50 + 30 && ahead.window.start <= 40);
  // A jump past the window: urgent, rendered in the same frame.
  const jump = scrollWindow(current, 6000, 300, 30, 300, 1000);
  assert.ok(jump && jump.urgent && jump.window.start <= 200 && jump.window.end >= 210);
  // Scrolling up builds the lead above.
  const up = scrollWindow({ start: 200, end: 260 }, 6000, 300, 30, -300, 1000);
  assert.ok(up && up.window.start < 180 && up.window.end >= 210);
});
