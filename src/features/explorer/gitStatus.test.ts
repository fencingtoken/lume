import { test } from "node:test";
import assert from "node:assert/strict";
import type { FileNode, GitFileStatus, GitStatusEntry } from "@/types";
import { buildGitStatusIndex, sortFileNodes } from "./gitStatus";

function entry(relPath: string, status: GitFileStatus, staged = false): GitStatusEntry {
  return { path: "/ws/" + relPath, relPath, status, staged };
}

function node(name: string, kind: "file" | "dir" = "file"): FileNode {
  return { name, path: "/ws/" + name, relPath: name, kind, size: 0, isSymlink: false, hidden: name.startsWith(".") };
}

test("no entries share one empty index", () => {
  const empty = buildGitStatusIndex(undefined);
  assert.equal(empty.total, 0);
  assert.equal(empty.files.size, 0);
  assert.equal(empty.dirs.size, 0);
  assert.equal(buildGitStatusIndex([]), empty);
});

test("folders summarise every change below them with the most urgent status", () => {
  const index = buildGitStatusIndex([
    entry("README.md", "modified"),
    entry("src/app/main.ts", "untracked"),
    entry("src/app/view.ts", "conflicted"),
    entry("src/lib.ts", "added", true),
  ]);
  assert.equal(index.total, 4);
  assert.equal(index.files.get("src/app/view.ts")?.status, "conflicted");
  assert.deepEqual(index.dirs.get("src"), { count: 3, status: "conflicted" });
  assert.deepEqual(index.dirs.get("src/app"), { count: 2, status: "conflicted" });
  // Top-level files do not create a summary for the root itself.
  assert.equal(index.dirs.has(""), false);
  assert.equal(index.dirs.has("README.md"), false);
});

test("a folder's status follows priority, not entry order", () => {
  const index = buildGitStatusIndex([
    entry("docs/a.md", "untracked"),
    entry("docs/b.md", "renamed"),
    entry("docs/c.md", "deleted"),
    entry("docs/d.md", "added"),
  ]);
  assert.deepEqual(index.dirs.get("docs"), { count: 4, status: "added" });
});

test("nodes sort folders first, then by natural, case-insensitive name", () => {
  const sorted = sortFileNodes([
    node("file10.md"),
    node("src", "dir"),
    node("File2.md"),
    node("assets", "dir"),
    node("file1.md"),
    node(".env"),
  ]);
  assert.deepEqual(
    sorted.map((item) => item.name),
    ["assets", "src", ".env", "file1.md", "File2.md", "file10.md"],
  );
});
