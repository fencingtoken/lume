import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitInfo, GitStatusEntry, TabTarget } from "@/types";
import {
  isRestorableTarget,
  keepsScheduledWrite,
  sameFields,
  stableGitInfo,
  stableGitStatus,
} from "./storeHelpers";

const info = (head: string): GitInfo => ({
  root: "/repo",
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  dirty: false,
  head,
  headShort: head.slice(0, 7),
  remote: null,
});

const row = (relPath: string, staged = false): GitStatusEntry => ({
  path: "/repo/" + relPath,
  relPath,
  status: "modified",
  staged,
});

test("a slower persist request never postpones a sooner draft flush", () => {
  // Draft flush (60 ms) scheduled at t=0, a 700 ms UI-state request at t=10.
  assert.equal(keepsScheduledWrite({ delay: 60, dueAt: 60 }, 700, 710), true);
  // A stream of 400 ms draft copies does not push back a pending flush either.
  assert.equal(keepsScheduledWrite({ delay: 60, dueAt: 60 }, 400, 420), true);
});

test("same-delay persist requests still debounce, sooner ones take over", () => {
  assert.equal(keepsScheduledWrite({ delay: 700, dueAt: 700 }, 700, 1200), false);
  assert.equal(keepsScheduledWrite({ delay: 700, dueAt: 700 }, 60, 160), false);
});

test("an identical git refresh keeps the previous info and status objects", () => {
  const previousInfo = info("abc1234def");
  assert.equal(stableGitInfo(previousInfo, info("abc1234def")), previousInfo);
  const previousRows = [row("a.md"), row("b.md", true)];
  assert.equal(stableGitStatus(previousRows, [row("a.md"), row("b.md", true)]), previousRows);
});

test("a changed git refresh returns the new values", () => {
  const next = info("fff0000aaa");
  assert.equal(stableGitInfo(info("abc1234def"), next), next);
  const rows = [row("a.md"), row("b.md")];
  const staged = [row("a.md"), row("b.md", true)];
  assert.equal(stableGitStatus(rows, staged), staged);
  const reordered = [row("b.md"), row("a.md")];
  assert.equal(stableGitStatus(rows, reordered), reordered);
  const shorter = [row("a.md")];
  assert.equal(stableGitStatus(rows, shorter), shorter);
});

test("the first git refresh for a key reports a value, even null", () => {
  assert.equal(stableGitInfo(undefined, null), null);
  const next = info("abc");
  assert.equal(stableGitInfo(undefined, next), next);
  assert.equal(stableGitInfo(null, next), next);
  const rows: GitStatusEntry[] = [];
  assert.equal(stableGitStatus(undefined, rows), rows);
});

test("sameFields tells a missing key from an undefined one", () => {
  assert.equal(sameFields({ a: 1, b: undefined }, { a: 1, c: undefined }), false);
  assert.equal(sameFields({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(sameFields({ a: 1, b: "x" }, { b: "x", a: 1 }), true);
});

test("persisted tab targets are rebuilt only when complete", () => {
  const ok: TabTarget[] = [
    { kind: "file", path: "/r/a.md", relPath: "a.md" },
    { kind: "git-diff", path: "/r/a.md", relPath: "a.md", status: "modified" },
    { kind: "commit", commitId: "abc1234" },
    {
      kind: "file-diff",
      left: { path: "/r/a.md", relPath: "a.md", name: "a.md" },
      right: { path: "/r/b.md", relPath: "b.md", name: "b.md" },
      workspaceId: "/r",
    },
  ];
  for (const target of ok) assert.equal(isRestorableTarget(target), true, target.kind);

  const broken = [
    { kind: "file", path: "", relPath: "a.md" },
    { kind: "file", path: "/r/a.md" },
    { kind: "commit" },
    { kind: "file-diff", left: { path: "/r/a.md" }, workspaceId: "/r" },
    { kind: "welcome" },
  ] as unknown as TabTarget[];
  for (const target of broken) assert.equal(isRestorableTarget(target), false, JSON.stringify(target));
});
