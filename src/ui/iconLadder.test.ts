import test from "node:test";
import assert from "node:assert/strict";
import { ICON_SIZES, iconStroke, iconStrokePx } from "./iconLadder";

test("ladder sizes are integers so 1x never lands on half pixels", () => {
  for (const size of ICON_SIZES) assert.equal(Number.isInteger(size), true);
});

test("rendered stroke follows size / 12, floored at 1px and capped at 1.5px", () => {
  const rendered = Object.fromEntries(ICON_SIZES.map((size) => [size, Math.round(iconStrokePx(size) * 100) / 100]));
  assert.deepEqual(rendered, { 10: 1, 12: 1, 14: 1.17, 16: 1.33, 20: 1.5, 24: 1.5 });
});

test("lucide strokeWidth reproduces the rendered stroke on the 24-unit grid", () => {
  for (const size of ICON_SIZES) {
    assert.ok(Math.abs((iconStroke(size) * size) / 24 - iconStrokePx(size)) < 0.01, "size " + size);
  }
  assert.equal(iconStroke(10), 2.4);
  assert.equal(iconStroke(16), 2);
  assert.equal(iconStroke(20), 1.8);
});

test("rendered stroke never gets lighter as icons grow", () => {
  for (let i = 1; i < ICON_SIZES.length; i++) {
    assert.ok(iconStrokePx(ICON_SIZES[i]) >= iconStrokePx(ICON_SIZES[i - 1]));
  }
});
