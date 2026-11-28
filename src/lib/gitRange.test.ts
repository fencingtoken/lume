import { test } from "node:test";
import assert from "node:assert/strict";
import { GIT_WORKTREE_REV } from "@/types";
import {
  isRangeTarget,
  rangeProblem,
  rangeTabId,
  rangeTarget,
  rangeTitle,
  revLabel,
  swappedRange,
} from "./gitRange";

test("revLabel shortens commit ids and names the working tree", () => {
  assert.equal(revLabel("feat/lume-v1", "工作区"), "feat/lume-v1");
  assert.equal(revLabel("9f2c1a7d3b2e4f6a8c0d1e2f3a4b5c6d7e8f9a0b", "工作区"), "9f2c1a7");
  assert.equal(revLabel("deadbeef", "工作区"), "deadbeef");
  assert.equal(revLabel(GIT_WORKTREE_REV, "工作区"), "工作区");
});

test("range targets title the reviewed side first and key on root, mode and both sides", () => {
  const target = rangeTarget({ rootPath: "/r", base: "main", head: "feature" }, "WT");
  assert.equal(target.mode, "mergeBase");
  assert.equal(rangeTitle(target), "feature ↔ main");
  const direct = rangeTarget({ rootPath: "/r", base: "main", head: "feature", mode: "direct" }, "WT");
  assert.notEqual(rangeTabId(target), rangeTabId(direct));
  assert.notEqual(rangeTabId(target), rangeTabId({ ...target, rootPath: "/other" }));
  assert.ok(isRangeTarget(target));
  assert.ok(!isRangeTarget({ ...target, base: "" }));
  assert.ok(!isRangeTarget({ ...target, mode: "sideways" as never }));
});

test("swapping flips sides and refuses the working tree", () => {
  const target = rangeTarget({ rootPath: "/r", base: "main", head: "feature" }, "WT");
  const swapped = swappedRange(target);
  assert.deepEqual(
    swapped && [swapped.base, swapped.head, rangeTitle(swapped)],
    ["feature", "main", "main ↔ feature"],
  );
  assert.equal(swappedRange(rangeTarget({ rootPath: "/r", base: "abc", head: GIT_WORKTREE_REV }, "WT")), null);
});

test("rangeProblem separates a missing revision and unrelated histories", () => {
  assert.deepEqual(rangeProblem(new Error("GIT_REV: feature/gone")), { kind: "rev", rev: "feature/gone" });
  assert.deepEqual(rangeProblem("GIT_NO_BASE: main and x have no common ancestor"), { kind: "noBase" });
  assert.equal(rangeProblem("GIT_RANGE: boom").kind, "other");
});