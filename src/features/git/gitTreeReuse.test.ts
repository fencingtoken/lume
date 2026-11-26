import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitFileStatus, GitStatusEntry } from "@/types";
import { buildGitTree, type GitTreeDir, type GitTreeFile, type GitTreeNode } from "./gitTree";
import { cachedGitTree, stabilizeTree } from "./gitTreeReuse";

function entry(relPath: string, status: GitFileStatus = "modified", staged = false): GitStatusEntry {
  return { path: "/repo/" + relPath, relPath, status, staged };
}

function dir(nodes: GitTreeNode[], name: string): GitTreeDir {
  const found = nodes.find((node) => node.kind === "dir" && node.name === name);
  assert.ok(found, "missing folder " + name);
  return found as GitTreeDir;
}

function file(parent: GitTreeDir, name: string): GitTreeFile {
  const found = parent.files.find((node) => node.name === name);
  assert.ok(found, "missing file " + name);
  return found;
}

// src/{a.ts, lib/{b.ts, c.ts}}, docs/guide.md, README.md
const base = [
  entry("src/a.ts"),
  entry("src/lib/b.ts"),
  entry("src/lib/c.ts", "added"),
  entry("docs/guide.md"),
  entry("README.md", "untracked"),
];

/** The previous tree after one stabilize pass, as ChangesSection keeps it. */
function settled(entries: GitStatusEntry[]): GitTreeNode[] {
  return stabilizeTree([], buildGitTree(entries));
}

test("an unchanged status list keeps the previous tree array and every node", () => {
  const previous = settled(base);
  // A refresh returns a new array holding the same (reused) row objects.
  const next = stabilizeTree(previous, buildGitTree([...base]));
  assert.equal(next, previous);
});

test("changing one file replaces only that file and its folder chain", () => {
  const previous = settled(base);
  const changed = entry("src/lib/b.ts", "deleted");
  const next = stabilizeTree(previous, buildGitTree(base.map((row) => (row.relPath === "src/lib/b.ts" ? changed : row))));
  assert.notEqual(next, previous);
  const [oldSrc, newSrc] = [dir(previous, "src"), dir(next, "src")];
  const [oldLib, newLib] = [dir(oldSrc.dirs, "lib"), dir(newSrc.dirs, "lib")];
  assert.notEqual(newSrc, oldSrc);
  assert.notEqual(newLib, oldLib);
  assert.deepEqual(newLib.statuses, ["deleted", "added"]);
  assert.notEqual(file(newLib, "b.ts"), file(oldLib, "b.ts"));
  assert.equal(file(newLib, "b.ts").entry, changed);
  // Siblings of the chain keep their objects.
  assert.equal(file(newLib, "c.ts"), file(oldLib, "c.ts"));
  assert.equal(file(newSrc, "a.ts"), file(oldSrc, "a.ts"));
  assert.equal(dir(next, "docs"), dir(previous, "docs"));
  assert.equal(next.find((node) => node.name === "README.md"), previous.find((node) => node.name === "README.md"));
});

test("adding a file replaces its folder chain and keeps other folders", () => {
  const previous = settled(base);
  const next = stabilizeTree(previous, buildGitTree([...base, entry("docs/api/index.md", "added")]));
  const docs = dir(next, "docs");
  assert.notEqual(docs, dir(previous, "docs"));
  assert.equal(docs.count, 2);
  assert.equal(file(docs, "guide.md"), file(dir(previous, "docs"), "guide.md"));
  assert.equal(dir(next, "src"), dir(previous, "src"));
});

test("removing files replaces the chain; an emptied folder disappears", () => {
  const previous = settled(base);
  const next = stabilizeTree(previous, buildGitTree(base.filter((row) => row.relPath !== "src/lib/c.ts" && row.relPath !== "docs/guide.md")));
  assert.equal(next.some((node) => node.name === "docs"), false);
  const src = dir(next, "src");
  assert.notEqual(src, dir(previous, "src"));
  assert.equal(src.count, 2);
  assert.deepEqual(dir(src.dirs, "lib").statuses, ["modified"]);
  assert.equal(file(src, "a.ts"), file(dir(previous, "src"), "a.ts"));
});

test("a status change of the same path counts as a change, not a reuse", () => {
  const previous = settled(base);
  const next = stabilizeTree(previous, buildGitTree(base.map((row) => (row.relPath === "src/a.ts" ? entry("src/a.ts", "conflicted") : row))));
  const src = dir(next, "src");
  assert.notEqual(src, dir(previous, "src"));
  assert.deepEqual(src.statuses, ["conflicted", "modified", "added"]);
  assert.equal(dir(src.dirs, "lib"), dir(dir(previous, "src").dirs, "lib"));
});

test("stabilizeTree never mutates the raw (cached) tree it reads", () => {
  const previous = settled(base);
  const entries = base.map((row) => (row.relPath === "src/lib/b.ts" ? entry("src/lib/b.ts", "deleted") : row));
  const raw = cachedGitTree(entries);
  const snapshot = JSON.stringify(raw);
  stabilizeTree(previous, raw);
  assert.equal(JSON.stringify(raw), snapshot);
  assert.equal(cachedGitTree(entries), raw);
});

test("cachedGitTree builds once per status list identity", () => {
  const list = [...base];
  assert.equal(cachedGitTree(list), cachedGitTree(list));
  assert.notEqual(cachedGitTree([...base]), cachedGitTree(list));
  assert.deepEqual(cachedGitTree([...base]), buildGitTree(base));
});
