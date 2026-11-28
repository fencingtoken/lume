import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitHunk } from "@/types";
import { groupHunks, hunkBarsKey, hunkLineSpan, leadingContext } from "./hunkBars";

const hunk = (id: string, side: GitHunk["side"], anchorLine: number, body: string): GitHunk => ({
  id,
  side,
  header: "@@ -1 +1 @@",
  oldStart: anchorLine,
  oldLines: 1,
  newStart: anchorLine,
  newLines: 1,
  anchorLine,
  body,
});

test("bars sit above the first changed line, not git's context", () => {
  assert.equal(leadingContext(" a\n b\n c\n-d\n+e\n f\n"), 3);
  assert.equal(leadingContext("-d\n+e\n"), 0);
  const groups = groupHunks([hunk("u1", "unstaged", 12, " a\n b\n c\n-d\n+e\n f\n")], 40);
  assert.deepEqual(groups.map((group) => group.line), [15]);
});

test("staged and unstaged hunks on one line share a bar, unstaged first; lines clamp", () => {
  const staged = hunk("s1", "staged", 5, "-x\n+y\n");
  const unstaged = hunk("u1", "unstaged", 5, "-x\n+z\n");
  const late = hunk("u2", "unstaged", 99, "+tail\n");
  const groups = groupHunks([staged, late, unstaged], 20);
  assert.deepEqual(
    groups.map((group) => [group.line, group.hunks.map((item) => item.id)]),
    [
      [5, ["u1", "s1"]],
      [20, ["u2"]],
    ],
  );
  assert.equal(hunkBarsKey([staged, unstaged]), "s1|u1");
});

test("the label spans the added lines", () => {
  assert.deepEqual(hunkLineSpan(hunk("a", "unstaged", 3, "-x\n+y\n+z\n"), 3), [3, 4]);
  // A pure deletion still names one line.
  assert.deepEqual(hunkLineSpan(hunk("b", "unstaged", 3, "-x\n"), 3), [3, 3]);
});
