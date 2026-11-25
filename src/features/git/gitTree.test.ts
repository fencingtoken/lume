import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitFileStatus, GitStatusEntry } from "@/types";
import { buildGitTree, filesInNode, type GitTreeDir } from "./gitTree";
import { countLineStats, fileBase, fileDir, splitLines } from "./diffModel";

function entry(relPath: string, status: GitFileStatus = "modified"): GitStatusEntry {
  return { path: "/repo/" + relPath, relPath, status, staged: false };
}

test("folders aggregate counts and statuses, most severe first", () => {
  const tree = buildGitTree([
    entry("src/b.ts", "added"),
    entry("src/lib/a.ts", "modified"),
    entry("src/lib/deep/c.ts", "conflicted"),
    entry("README.md", "untracked"),
  ]);
  assert.deepEqual(tree.map((node) => node.name), ["src", "README.md"]);
  const src = tree[0] as GitTreeDir;
  assert.equal(src.count, 3);
  assert.deepEqual(src.statuses, ["conflicted", "modified", "added"]);
  assert.deepEqual(src.dirs.map((dir) => dir.path), ["src/lib"]);
  assert.deepEqual(src.dirs[0].statuses, ["conflicted", "modified"]);
  assert.deepEqual(
    filesInNode(src).map((file) => file.relPath).sort(),
    ["src/b.ts", "src/lib/a.ts", "src/lib/deep/c.ts"],
  );
});

test("duplicate paths collapse and names sort case-insensitively", () => {
  const tree = buildGitTree([entry("b.txt"), entry("A.txt"), entry("b.txt", "deleted"), entry("")]);
  assert.deepEqual(tree.map((node) => node.name), ["A.txt", "b.txt"]);
});

test("a wide folder builds quickly", () => {
  const entries = Array.from({ length: 20_000 }, (_, index) => entry("out/file" + index + ".txt"));
  const started = performance.now();
  const tree = buildGitTree(entries);
  assert.equal((tree[0] as GitTreeDir).count, 20_000);
  assert.ok(performance.now() - started < 2000);
});

test("line stats count an LCS edit script", () => {
  assert.deepEqual(countLineStats("a\nb\nc", "a\nx\nc"), { additions: 1, deletions: 1 });
  assert.deepEqual(countLineStats("", "a\nb"), { additions: 2, deletions: 0 });
  assert.deepEqual(countLineStats("a\r\nb", "a\nb"), { additions: 0, deletions: 0 });
  assert.deepEqual(countLineStats("a\nb\nc\nd", "b\nc\nd\na"), { additions: 1, deletions: 1 });
});

test("path helpers split folder and name", () => {
  assert.equal(fileDir("src\\a\\b.ts"), "src/a");
  assert.equal(fileBase("src/a/b.ts"), "b.ts");
  assert.equal(fileDir("b.ts"), "");
  assert.deepEqual(splitLines(""), []);
});
