import { test } from "node:test";
import assert from "node:assert/strict";
import { WINDOWS_TEXT } from "./windows";

test("Windows wording covers both languages and names no macOS place", () => {
  const zhKeys = Object.keys(WINDOWS_TEXT.zh).sort();
  const enKeys = Object.keys(WINDOWS_TEXT.en).sort();
  // workspace.revealSpec names no place in English ("Reveal workspace file").
  assert.deepEqual(
    zhKeys.filter((key) => key !== "workspace.revealSpec"),
    enKeys,
  );
  for (const text of [...Object.values(WINDOWS_TEXT.zh), ...Object.values(WINDOWS_TEXT.en)]) {
    assert.doesNotMatch(text ?? "", /访达|废纸篓|Finder|Trash|macOS/);
  }
});
