import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitCommitFile, GitFileStatus, GitStatusEntry } from "@/types";
import {
  buildCommitTree,
  buildGitTree,
  filesInNode,
  pathAncestors,
  visibleTreeRows,
  type GitTreeDir,
  type GitTreeFile,
} from "./gitTree";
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

function commitFile(
  path: string,
  status: GitFileStatus = "modified",
  oldPath: string | null = null,
): GitCommitFile {
  return { path, oldPath, status, additions: 1, deletions: 0, binary: false };
}

test("commit trees group by the new path and keep the rename old path", () => {
  const tree = buildCommitTree([
    commitFile("src/new.ts", "renamed", "src/old.ts"),
    commitFile("docs/gone.md", "deleted"),
    commitFile("src/app/a.ts", "added"),
    commitFile("assets/logo.png", "added"),
  ]);
  assert.deepEqual(tree.map((node) => node.name), ["assets", "docs", "src"]);
  const src = tree[2] as GitTreeDir;
  assert.equal(src.count, 2);
  assert.deepEqual(src.statuses, ["added", "renamed"]);
  const renamed = filesInNode(src).find((file) => file.relPath === "src/new.ts") as GitTreeFile;
  assert.equal(renamed.oldPath, "src/old.ts");
  assert.equal(renamed.entry.status, "renamed");
  // A deletion still belongs to its last known folder.
  assert.deepEqual((tree[1] as GitTreeDir).files.map((file) => file.entry.status), ["deleted"]);
});

test("commit folder statuses aggregate most severe first across levels", () => {
  const tree = buildCommitTree([
    commitFile("src/modified.ts", "modified"),
    commitFile("src/deep/conflicted.ts", "conflicted"),
    commitFile("src/deep/renamed.ts", "renamed"),
    commitFile("src/deep/more/added.ts", "added"),
  ]);
  const src = tree[0] as GitTreeDir;
  assert.equal(src.count, 4);
  assert.deepEqual(src.statuses, ["conflicted", "modified", "added", "renamed"]);
  assert.deepEqual(src.dirs[0].statuses, ["conflicted", "added", "renamed"]);
});

test("visibleTreeRows flattens only the open folders at the right depth", () => {
  const tree = buildCommitTree([
    commitFile("src/app/a.ts"),
    commitFile("src/app/deep/b.ts"),
    commitFile("docs/guide/c.md"),
    commitFile("README.md"),
  ]);
  const all = visibleTreeRows(tree, () => true);
  assert.deepEqual(
    all.map(({ node, depth }) => node.kind + ":" + (node.kind === "dir" ? node.path : node.relPath) + "@" + depth),
    [
      "dir:docs@0",
      "dir:docs/guide@1",
      "file:docs/guide/c.md@2",
      "dir:src@0",
      "dir:src/app@1",
      "dir:src/app/deep@2",
      "file:src/app/deep/b.ts@3",
      "file:src/app/a.ts@2",
      "file:README.md@0",
    ],
  );
  const oneLevel = visibleTreeRows(tree, (_node, depth) => depth === 0);
  assert.deepEqual(
    oneLevel.map(({ node, depth }) => node.kind + ":" + (node.kind === "dir" ? node.path : node.relPath) + "@" + depth),
    ["dir:docs@0", "dir:docs/guide@1", "dir:src@0", "dir:src/app@1", "file:README.md@0"],
  );
});

test("pathAncestors lists every folder above a file", () => {
  assert.deepEqual(pathAncestors("a/b/c.ts"), ["a", "a/b"]);
  assert.deepEqual(pathAncestors("a.ts"), []);
  assert.deepEqual(pathAncestors(""), []);
});

test("a 275-file commit builds and flattens quickly", () => {
  const files = Array.from({ length: 275 }, (_, index) =>
    commitFile("src/group-" + (index % 12) + "/deep/file-" + index + ".ts", index % 4 === 0 ? "deleted" : "modified"),
  );
  const started = performance.now();
  const tree = buildCommitTree(files);
  const rows = visibleTreeRows(tree, () => true);
  assert.equal(rows.filter(({ node }) => node.kind === "file").length, 275);
  assert.ok(performance.now() - started < 1000);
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
