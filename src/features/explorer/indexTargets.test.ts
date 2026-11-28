import { test } from "node:test";
import assert from "node:assert/strict";
import type { Workspace, WorkspaceRoot } from "@/types";
import { indexTargets, resolveIndexPath } from "./indexTargets";

const root = (path: string, name: string, available = true): WorkspaceRoot => ({
  id: path,
  path,
  name,
  isGit: false,
  gitBranch: null,
  gitRoot: null,
  available,
});

test("a folder indexes itself without a prefix; a single file has nothing to index", () => {
  const folder = { id: "/a", path: "/a", name: "a", kind: "folder" } as Workspace;
  assert.deepEqual(indexTargets(folder), [{ prefix: "", path: "/a" }]);
  assert.deepEqual(indexTargets({ ...folder, kind: "file" } as Workspace), []);
  assert.deepEqual(indexTargets(null), []);
});

test("a group indexes every available root under its name, numbering duplicate names", () => {
  const group = {
    id: "g",
    path: "/x/app",
    name: "g",
    kind: "workspace",
    roots: [root("/x/app", "app"), root("/y/app", "app"), root("/z/docs", "docs", false), root("/w/web", "web")],
  } as Workspace;
  const targets = indexTargets(group);
  assert.deepEqual(targets, [
    { prefix: "app/", path: "/x/app" },
    { prefix: "app (2)/", path: "/y/app" },
    { prefix: "web/", path: "/w/web" },
  ]);
  assert.equal(resolveIndexPath(targets, "app/src/main.ts"), "/x/app/src/main.ts");
  assert.equal(resolveIndexPath(targets, "app (2)/README.md"), "/y/app/README.md");
  assert.equal(resolveIndexPath(targets, "docs/a.md"), null);
  assert.equal(resolveIndexPath([{ prefix: "", path: "/a/" }], "b/c.txt"), "/a/b/c.txt");
});
