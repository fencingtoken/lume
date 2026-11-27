import test from "node:test";
import assert from "node:assert/strict";
import { NEAR_BOTTOM, NEAR_LEFT, nearToolbar } from "./useToolbarReveal";

// A 1000x800 pane at the window origin; the toolbar hugs its top-right corner
// (top 10px, right 14px, 270x34px), as in code.css.
const root = { left: 0, top: 0, right: 1000, bottom: 800 };
const toolbar = { left: 716, top: 10, right: 986, bottom: 44 };

test("the pointer on or right beside the toolbar reveals it", () => {
  assert.equal(nearToolbar(800, 25, toolbar, root), true);
  assert.equal(nearToolbar(toolbar.left - NEAR_LEFT, 25, toolbar, root), true);
  assert.equal(nearToolbar(800, toolbar.bottom + NEAR_BOTTOM, toolbar, root), true);
  // The strips between the toolbar and the pane's top / right edges count too.
  assert.equal(nearToolbar(800, 2, toolbar, root), true);
  assert.equal(nearToolbar(995, 25, toolbar, root), true);
});

test("reading anywhere else keeps it hidden", () => {
  // Line 1 near its start, the middle of the file, the gutter.
  assert.equal(nearToolbar(120, 20, toolbar, root), false);
  assert.equal(nearToolbar(500, 400, toolbar, root), false);
  assert.equal(nearToolbar(20, 20, toolbar, root), false);
  // Just past the reveal margins.
  assert.equal(nearToolbar(toolbar.left - NEAR_LEFT - 1, 25, toolbar, root), false);
  assert.equal(nearToolbar(800, toolbar.bottom + NEAR_BOTTOM + 1, toolbar, root), false);
});
