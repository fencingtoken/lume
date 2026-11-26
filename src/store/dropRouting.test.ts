import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workspace } from "@/types";
import { dropOverlayTitle, planDrop } from "./dropRouting.ts";

const folder = (id: string, path: string): Workspace =>
  ({ id, path, name: path.split("/").pop(), kind: "folder", ignore: [], isGit: false, gitBranch: null, gitRoot: null }) as unknown as Workspace;
const group = (id: string, roots: string[]): Workspace =>
  ({
    id,
    path: "/Users/me/group.code-workspace",
    name: "group",
    kind: "workspace",
    ignore: [],
    isGit: false,
    gitBranch: null,
    gitRoot: null,
    roots: roots.map((path) => ({ id: path, path, name: path.split("/").pop(), isGit: false, gitBranch: null, gitRoot: null })),
  }) as unknown as Workspace;
const standalone = (id: string, file: string): Workspace =>
  ({ id, path: file.slice(0, file.lastIndexOf("/")), name: "x", kind: "file", entryFile: file, ignore: [], isGit: false, gitBranch: null, gitRoot: null }) as unknown as Workspace;

const lume = folder("lume", "/Users/me/lume");
const notes = folder("notes", "/Users/me/notes");
const dir = (path: string) => ({ path, name: path.split("/").pop() ?? path, kind: "dir" as const });
const file = (path: string) => ({ path, name: path.split("/").pop() ?? path, kind: "file" as const });

test("a folder that is not open becomes a workspace", () => {
  assert.equal(planDrop(dir("/Users/me/other"), [lume], "lume").action, "add-workspace");
  assert.equal(planDrop(dir("/Users/me/other"), [], null).action, "add-workspace");
});

test("an open workspace folder is switched to, not added twice", () => {
  const plan = planDrop(dir("/Users/me/notes/"), [lume, notes], "lume");
  assert.deepEqual([plan.action, "workspaceId" in plan && plan.workspaceId], ["switch-workspace", "notes"]);
  const multi = group("g", ["/Users/me/api", "/Users/me/web"]);
  const root = planDrop(dir("/Users/me/web"), [multi], "g");
  assert.equal(root.action, "switch-workspace");
});

test("a folder inside a workspace is revealed there without nesting", () => {
  const plan = planDrop(dir("/Users/me/lume/src/store"), [lume, notes], "notes");
  assert.deepEqual([plan.action, "workspaceId" in plan && plan.workspaceId], ["reveal-folder", "lume"]);
  // Sibling prefixes are not "inside".
  assert.equal(planDrop(dir("/Users/me/lume-old/src"), [lume], "lume").action, "add-workspace");
});

test("a file inside a workspace opens there, preferring the active owner", () => {
  const nested = folder("nested", "/Users/me/lume/docs");
  const plan = planDrop(file("/Users/me/lume/docs/a.md"), [lume, nested], "lume");
  assert.deepEqual([plan.action, "workspaceId" in plan && plan.workspaceId], ["open-file", "lume"]);
  const deepest = planDrop(file("/Users/me/lume/docs/a.md"), [lume, nested], null);
  assert.equal("workspaceId" in deepest && deepest.workspaceId, "nested");
});

test("a file outside every workspace opens as an outside tab in the current one", () => {
  const plan = planDrop(file("/Users/me/Desktop/report.pdf"), [lume, notes], "notes");
  assert.deepEqual([plan.action, "workspaceId" in plan && plan.workspaceId], ["open-outside", "notes"]);
  // A standalone file card's folder does not own its neighbours.
  const card = standalone("card", "/Users/me/Desktop/a.md");
  assert.equal(planDrop(file("/Users/me/Desktop/b.md"), [card], "card").action, "open-outside");
  assert.equal(planDrop(file("/Users/me/Desktop/a.md"), [card], "card").action, "open-file");
});

test("without a current workspace an outside file falls back to a standalone file", () => {
  assert.equal(planDrop(file("/Users/me/Desktop/report.pdf"), [lume], null).action, "open-standalone");
  assert.equal(planDrop(file("/Users/me/Desktop/report.pdf"), [], null).action, "open-standalone");
});

test("overlay titles follow the plans", () => {
  const add = planDrop(dir("/Users/me/other"), [], null);
  assert.deepEqual(dropOverlayTitle([add]), { key: "explorer.drop.addWorkspace", params: { name: "other" } });
  const open = planDrop(file("/Users/me/x/report.pdf"), [], null);
  assert.deepEqual(dropOverlayTitle([open]), { key: "explorer.drop.openFile", params: { name: "report.pdf" } });
  assert.deepEqual(dropOverlayTitle([open, open, open]), { key: "explorer.drop.openFiles", params: { count: 3 } });
  assert.equal(dropOverlayTitle([open, add]).key, "explorer.drop.openItems");
  assert.equal(dropOverlayTitle([planDrop(dir("/Users/me/notes"), [notes], null)]).key, "explorer.drop.switchWorkspace");
});
