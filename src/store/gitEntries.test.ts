import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitFileStatus, GitStatusEntry } from "@/types";
import { refreshedGitStatus, refreshedRootStatuses, reuseGitEntries } from "./gitEntries";

const row = (relPath: string, staged = false, status: GitFileStatus = "modified", root = "/repo"): GitStatusEntry => ({
  path: root + "/" + relPath,
  relPath,
  status,
  staged,
});

// A refresh always returns fresh objects, even for rows that did not change.
const fresh = (rows: GitStatusEntry[]) => rows.map((entry) => ({ ...entry }));

test("rows with the same values reuse the previous objects", () => {
  const previous = [row("a.md"), row("b.md"), row("c.md", true)];
  const next = reuseGitEntries(previous, fresh(previous));
  next.forEach((entry, index) => assert.equal(entry, previous[index]));
  assert.equal(refreshedGitStatus(previous, fresh(previous)), previous);
});

test("staging one file replaces only that row", () => {
  const previous = [row("a.md"), row("b.md"), row("c.md")];
  const next = refreshedGitStatus(previous, [row("a.md"), row("b.md", true), row("c.md")]);
  assert.notEqual(next, previous);
  assert.equal(next[0], previous[0]);
  assert.equal(next[2], previous[2]);
  assert.notEqual(next[1], previous[1]);
  assert.equal(next[1].staged, true);
});

test("a status change on the same path is a new row", () => {
  const previous = [row("a.md"), row("b.md")];
  const next = refreshedGitStatus(previous, [row("a.md"), row("b.md", false, "deleted")]);
  assert.equal(next[0], previous[0]);
  assert.notEqual(next[1], previous[1]);
  assert.equal(next[1].status, "deleted");
});

test("added and removed rows: survivors keep their objects", () => {
  const previous = [row("a.md"), row("b.md"), row("c.md")];
  const next = refreshedGitStatus(previous, [row("a.md"), row("c.md"), row("d.md", false, "untracked")]);
  assert.equal(next.length, 3);
  assert.equal(next[0], previous[0]);
  assert.equal(next[1], previous[2]);
  assert.equal(previous.includes(next[2]), false);
});

test("a path listed staged and unstaged matches each side separately", () => {
  const previous = [row("a.md", true, "added"), row("a.md", false, "modified")];
  const next = reuseGitEntries(previous, [row("a.md", false, "modified"), row("a.md", true, "added")]);
  assert.equal(next[0], previous[1]);
  assert.equal(next[1], previous[0]);
});

test("no previous list (first load) returns the new rows as they are", () => {
  const next = [row("a.md")];
  assert.equal(reuseGitEntries(undefined, next), next);
  assert.equal(refreshedGitStatus(undefined, next), next);
});

test("multi-root: an untouched root keeps its list, the merge shares row objects", () => {
  const rootA = [row("a.md", false, "modified", "/a"), row("b.md", false, "modified", "/a")];
  const rootB = [row("x.ts", false, "modified", "/b"), row("y.ts", false, "untracked", "/b")];
  const merged = [...rootA, ...rootB];
  const result = refreshedRootStatuses({ a: rootA, b: rootB }, merged, [
    { id: "a", status: fresh(rootA) },
    { id: "b", status: [row("x.ts", true, "modified", "/b"), { ...rootB[1] }] },
  ]);
  assert.equal(result.byRoot[0], rootA);
  assert.notEqual(result.byRoot[1], rootB);
  assert.equal(result.byRoot[1][1], rootB[1]);
  assert.equal(result.byRoot[1][0].staged, true);
  assert.notEqual(result.merged, merged);
  assert.deepEqual(result.merged, [...result.byRoot[0], ...result.byRoot[1]]);
  result.merged.forEach((entry, index) => assert.equal(entry, [...result.byRoot[0], ...result.byRoot[1]][index]));
  assert.equal(result.merged[0], merged[0]);
  assert.equal(result.merged[3], merged[3]);
});

test("multi-root: nothing changed keeps every per-root list and the merge", () => {
  const rootA = [row("a.md", false, "modified", "/a")];
  const rootB = [row("x.ts", true, "added", "/b")];
  const merged = [...rootA, ...rootB];
  const result = refreshedRootStatuses({ a: rootA, b: rootB }, merged, [
    { id: "a", status: fresh(rootA) },
    { id: "b", status: fresh(rootB) },
  ]);
  assert.equal(result.byRoot[0], rootA);
  assert.equal(result.byRoot[1], rootB);
  assert.equal(result.merged, merged);
});

test("multi-root: a root that appears for the first time joins the merge", () => {
  const rootA = [row("a.md", false, "modified", "/a")];
  const result = refreshedRootStatuses({ a: rootA }, rootA, [
    { id: "a", status: fresh(rootA) },
    { id: "b", status: [row("x.ts", false, "untracked", "/b")] },
  ]);
  assert.equal(result.byRoot[0], rootA);
  assert.equal(result.merged.length, 2);
  assert.equal(result.merged[0], rootA[0]);
  assert.equal(result.merged[1], result.byRoot[1][0]);
});
