import { test } from "node:test";
import assert from "node:assert/strict";
import { isZoomKey, normalizeUiZoom, stepUiZoom, UI_ZOOM_LEVELS, zoomKeyAction } from "./uiZoom";

test("zoom levels step in order and clamp at both ends", () => {
  assert.deepEqual([...UI_ZOOM_LEVELS], [80, 90, 100, 110, 125, 150]);
  assert.equal(stepUiZoom(100, "in"), 110);
  assert.equal(stepUiZoom(110, "in"), 125);
  assert.equal(stepUiZoom(150, "in"), 150);
  assert.equal(stepUiZoom(90, "out"), 80);
  assert.equal(stepUiZoom(80, "out"), 80);
  assert.equal(stepUiZoom(150, "reset"), 100);
});

test("stored values snap to the nearest level", () => {
  assert.equal(normalizeUiZoom(undefined), 100);
  assert.equal(normalizeUiZoom(Number.NaN), 100);
  assert.equal(normalizeUiZoom(10), 80);
  assert.equal(normalizeUiZoom(400), 150);
  assert.equal(normalizeUiZoom(120), 125);
  assert.equal(stepUiZoom(104, "in"), 110);
});

test("zoom keys map to actions; Alt never zooms", () => {
  assert.equal(zoomKeyAction({ key: "=", code: "Equal", altKey: false }), "in");
  assert.equal(zoomKeyAction({ key: "+", code: "Equal", altKey: false }), "in");
  assert.equal(zoomKeyAction({ key: "-", code: "Minus", altKey: false }), "out");
  assert.equal(zoomKeyAction({ key: "0", code: "Digit0", altKey: false }), "reset");
  assert.equal(zoomKeyAction({ key: "≠", code: "Equal", altKey: true }), null);
  assert.equal(zoomKeyAction({ key: "1", code: "Digit1", altKey: false }), null);
  assert.equal(isZoomKey("="), true);
  assert.equal(isZoomKey("1"), false);
});
