import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PITCH, listHeight, parsePitch, revealScrollTop } from "./outlineRows";

test("parsePitch reads the token and falls back on junk", () => {
  assert.equal(parsePitch(" 30px"), 30);
  assert.equal(parsePitch(""), DEFAULT_PITCH);
  assert.equal(parsePitch("calc(1px + 2px)"), DEFAULT_PITCH);
  assert.equal(parsePitch("0px"), DEFAULT_PITCH);
});

test("listHeight leaves out the trailing gap", () => {
  assert.equal(listHeight(0, 32), 0);
  assert.equal(listHeight(1, 32), 31);
  assert.equal(listHeight(1500, 32), 47999);
});

test("revealScrollTop mirrors scrollIntoView nearest", () => {
  // Row 0 at the top padding, already visible.
  assert.equal(revealScrollTop(0, 32, 8, 0, 300), null);
  // Fully visible in the middle: no scroll.
  assert.equal(revealScrollTop(5, 32, 8, 0, 300), null);
  // Below the viewport: align its bottom with the viewport bottom.
  assert.equal(revealScrollTop(20, 32, 8, 0, 300), 8 + 20 * 32 + 31 - 300);
  // Partly below: still scrolls just enough.
  assert.equal(revealScrollTop(8, 32, 8, 0, 290), 8 + 8 * 32 + 31 - 290);
  // Above the viewport: align its top.
  assert.equal(revealScrollTop(3, 32, 8, 500, 300), 8 + 3 * 32);
  // Unmeasured viewport or no active row.
  assert.equal(revealScrollTop(3, 32, 8, 0, 0), null);
  assert.equal(revealScrollTop(-1, 32, 8, 0, 300), null);
  // A viewport shorter than a row aligns the top.
  assert.equal(revealScrollTop(4, 32, 8, 0, 20), 8 + 4 * 32);
});
