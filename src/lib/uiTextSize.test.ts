import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUiTextSize, UI_TEXT_SIZE_DEFAULT, UI_TEXT_SIZES } from "./uiTextSize";

test("normalizeUiTextSize keeps known sizes", () => {
  for (const size of UI_TEXT_SIZES) assert.equal(normalizeUiTextSize(size), size);
});

test("normalizeUiTextSize falls back to standard", () => {
  assert.equal(UI_TEXT_SIZE_DEFAULT, "standard");
  for (const value of [undefined, null, "", "huge", 13, "Small"]) {
    assert.equal(normalizeUiTextSize(value), "standard");
  }
});
