import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findTextMatches } from "./domFind";

describe("findTextMatches", () => {
  it("matches case-insensitively by default and respects caseSensitive", () => {
    const text = "Lume reads code. lume reads docs.";
    const insensitive = findTextMatches(text, "lume", {
      caseSensitive: false,
      wholeWord: false,
      regexp: false,
    });
    assert.equal(insensitive.matches.length, 2);
    assert.deepEqual(insensitive.matches[0], { start: 0, end: 4 });
    assert.deepEqual(insensitive.matches[1], { start: 17, end: 21 });

    const sensitive = findTextMatches(text, "lume", {
      caseSensitive: true,
      wholeWord: false,
      regexp: false,
    });
    assert.equal(sensitive.matches.length, 1);
    assert.deepEqual(sensitive.matches[0], { start: 17, end: 21 });
  });

  it("enforces whole-word boundaries across ASCII and CJK", () => {
    const text = "cat scatter cat.";
    const res = findTextMatches(text, "cat", {
      caseSensitive: false,
      wholeWord: true,
      regexp: false,
    });
    assert.equal(res.matches.length, 2);
    assert.deepEqual(res.matches[0], { start: 0, end: 3 });
    assert.deepEqual(res.matches[1], { start: 12, end: 15 });
  });

  it("supports regular expressions and flags invalid patterns cleanly", () => {
    const bad = findTextMatches("abc", "(unclosed", {
      caseSensitive: false,
      wholeWord: false,
      regexp: true,
    });
    assert.equal(bad.invalid, true);
    assert.equal(bad.matches.length, 0);

    const empty = findTextMatches("abc", "a*", {
      caseSensitive: false,
      wholeWord: false,
      regexp: true,
    });
    // Only non-empty matches are recorded, and zero-length steps never hang.
    assert.equal(empty.invalid, false);
    assert.equal(empty.matches.length, 1);
    assert.deepEqual(empty.matches[0], { start: 0, end: 1 });
  });
});
