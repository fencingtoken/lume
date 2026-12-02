import { test } from "node:test";
import assert from "node:assert/strict";
import { clampCommitSide, commitSideBounds, COMMIT_SIDE_DEFAULT, COMMIT_SIDE_MAX, COMMIT_SIDE_MIN } from "./commitSide";

test("the file list keeps a floor and a ceiling", () => {
  const bounds = commitSideBounds(1600);
  assert.equal(bounds.min, COMMIT_SIDE_MIN);
  assert.equal(bounds.max, COMMIT_SIDE_MAX);
  // Clamped from both sides, and never below the floor.
  assert.equal(clampCommitSide(10, 1600), COMMIT_SIDE_MIN);
  assert.equal(clampCommitSide(5000, 1600), COMMIT_SIDE_MAX);
  assert.equal(clampCommitSide(360.4, 1600), 360);
});

test("a narrow body leaves the diff pane its own space", () => {
  // 700px body: 320px for the diff leaves 380, still above the floor.
  assert.equal(commitSideBounds(700).max, 380);
  assert.equal(clampCommitSide(500, 700), 380);
  // Below the floor the list still gets its minimum; the panes share a 980px
  // window at worst, so this is a guard rather than a layout.
  assert.equal(commitSideBounds(400).max, COMMIT_SIDE_MIN);
  assert.equal(clampCommitSide(400, 400), COMMIT_SIDE_MIN);
});

test("a nonsense stored value falls back to the default", () => {
  assert.equal(clampCommitSide(Number.NaN, 1600), COMMIT_SIDE_DEFAULT);
});
