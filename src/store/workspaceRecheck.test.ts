import { test } from "node:test";
import assert from "node:assert/strict";
import type { Workspace } from "@/types";
import { recheckWorkspace, type OpenedFolder } from "./workspaceRecheck";

const opener = (readable: string[]) => async (path: string): Promise<OpenedFolder> => {
  if (!readable.includes(path)) throw new Error("not found: " + path);
  return { id: path, path, name: path.split("/").pop() ?? path, isGit: true, gitBranch: "main", gitRoot: path };
};

const folder: Workspace = {
  id: "/v/atlas",
  path: "/v/atlas",
  name: "atlas",
  kind: "folder",
  isGit: false,
  gitBranch: null,
  gitRoot: null,
  ignore: [],
  addedAt: 1,
  lastOpenedAt: 1,
  available: false,
  roots: [{ id: "/v/atlas", path: "/v/atlas", name: "atlas", isGit: false, gitBranch: null, gitRoot: null, available: false }],
} as Workspace;

test("a folder that came back is available again with fresh git facts and the same identity", async () => {
  const result = await recheckWorkspace(folder, opener(["/v/atlas"]));
  assert.equal(result.restored, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.workspace.available, true);
  assert.equal(result.workspace.isGit, true);
  assert.equal(result.workspace.gitBranch, "main");
  assert.equal(result.workspace.id, "/v/atlas");
  assert.equal(result.workspace.lastOpenedAt, 1, "a recheck does not reorder the recent list");
});

test("a folder that is still missing stays unavailable", async () => {
  const result = await recheckWorkspace(folder, opener([]));
  assert.equal(result.restored, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.workspace.available, false);
  assert.equal(result.workspace.isGit, false);
});

test("a group without a spec marks each root by its own answer and keeps root names", async () => {
  const group = {
    ...folder,
    id: "group-1",
    kind: "workspace",
    name: "Team",
    specPath: undefined,
    roots: [
      { id: "/v/a", path: "/v/a", name: "Alpha", isGit: false, gitBranch: null, gitRoot: null, available: true },
      { id: "/v/b", path: "/v/b", name: "Beta", isGit: false, gitBranch: null, gitRoot: null, available: false },
      { id: "/v/c", path: "/v/c", name: "Gamma", isGit: false, gitBranch: null, gitRoot: null, available: false },
    ],
  } as Workspace;
  const result = await recheckWorkspace(group, opener(["/v/a", "/v/b"]));
  assert.equal(result.restored, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(
    result.workspace.roots?.map((root) => [root.name, root.available]),
    [["Alpha", true], ["Beta", true], ["Gamma", false]],
  );
  assert.equal(result.workspace.available, false, "one root is still missing");
  assert.equal(result.workspace.name, "Team");
});

test("a single file rechecks its parent folder scope and keeps its entry file", async () => {
  const file = { ...folder, id: "file:/v/notes/a.md", kind: "file", path: "/v/notes", entryFile: "/v/notes/a.md", roots: undefined } as Workspace;
  const back = await recheckWorkspace(file, opener(["/v/notes"]));
  assert.equal(back.workspace.available, true);
  assert.equal(back.restored, 1);
  assert.equal(back.workspace.entryFile, "/v/notes/a.md");
  assert.equal(back.workspace.isGit, false);
  const still = await recheckWorkspace(file, opener([]));
  assert.equal(still.workspace.available, false);
  assert.equal(still.failed, 1);
});
