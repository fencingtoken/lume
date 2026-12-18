import { test } from "node:test";
import assert from "node:assert/strict";
import type { Tab, Workspace, WorkspaceRoot } from "@/types";
import type { AppState } from "@/store/appState";
import { api } from "@/lib/ipc";
import type { MockOpenDialogState, WorkspaceSpec } from "@/lib/ipc";
// These slices load tabHelpers/i18n, which load the composed store. Evaluate
// the store first so its slice exports are initialised before a slice module
// is imported directly by this test.
import "@/store/appStore";
import { createWorkspaceSlice } from "./workspace";
import { createWorkspaceGroupSlice } from "./workspaceGroup";

// Removing a workspace schedules a debounced state write and reads the browser
// dialog fallback. Give the store a timer host and a controllable confirmation.
const timers: ReturnType<typeof setTimeout>[] = [];
let confirmAnswer = true;
const confirmMessages: string[] = [];
const refreshCalls: (string | undefined)[] = [];
interface TestWindow {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  confirm: (message?: string) => boolean;
  __lumeMockOpen?: MockOpenDialogState;
}
(globalThis as { window?: unknown }).window ??= {};
const testWindow = (globalThis as unknown as { window: TestWindow }).window;
testWindow.setTimeout = (fn, ms) => {
  const timer = setTimeout(() => undefined, ms);
  timers.push(timer);
  void fn;
  return timer;
};
testWindow.clearTimeout = (timer) => clearTimeout(timer);
testWindow.confirm = (message) => {
  confirmMessages.push(message ?? "");
  return confirmAnswer;
};

// Keep the slice actions deterministic: workspace_open answers any path as a
// plain folder and the spec read/write goes through the browser mock's
// window.__lumeMockOpen seam. Release calls are no-ops.
const originalApi = {
  workspaceOpen: api.workspaceOpen,
  listDir: api.listDir,
  workspaceClose: api.workspaceClose,
  goXrefClose: api.goXrefClose,
  tsRelease: api.tsRelease,
  javaRelease: api.javaRelease,
};
api.workspaceOpen = async (path) => {
  const key = path.replace(/\/+$/, "");
  const git = key === GIT_FOLDER;
  return {
    id: key,
    path: key,
    name: key.split("/").pop() ?? key,
    isGit: git,
    gitBranch: git ? "main" : null,
    gitRoot: git ? key : null,
  } as Workspace;
};
api.listDir = async () => [];
api.workspaceClose = async () => {};
api.goXrefClose = async () => {};
api.tsRelease = async () => null;
api.javaRelease = async () => null;

test.beforeEach(() => {
  confirmAnswer = true;
  confirmMessages.length = 0;
  refreshCalls.length = 0;
  delete testWindow.__lumeMockOpen;
});
test.after(() => {
  Object.assign(api, originalApi);
  delete testWindow.__lumeMockOpen;
  timers.forEach((timer) => clearTimeout(timer));
});

const ATLAS = "/Users/demo/atlas";
const NEW_FOLDER = "/Users/demo/fresh";
const GIT_FOLDER = "/Users/demo/git-repo";
const ALPHA = "/Users/demo/alpha";
const BETA = "/Users/demo/beta";
const SPEC = "/Users/demo/team.code-workspace";
const GROUP_ID = "workspace:" + SPEC;

const folder = (id: string): Workspace =>
  ({
    id,
    path: id,
    name: id.split("/").pop() ?? id,
    kind: "folder",
    isGit: false,
    gitBranch: null,
    gitRoot: null,
    ignore: [],
    addedAt: 1,
    lastOpenedAt: 1,
    available: true,
  }) as Workspace;

function fileTab(id: string, workspaceId: string, path: string, extra: Partial<Tab> = {}): Tab {
  return {
    id,
    workspaceId,
    target: { kind: "file", path, relPath: path.split("/").pop() ?? path },
    title: path.split("/").pop() ?? path,
    subtitle: "",
    preview: false,
    revealToken: 0,
    reloadToken: 0,
    ...extra,
  } as Tab;
}

const root = (path: string): WorkspaceRoot => ({
  id: path,
  path,
  name: path.split("/").pop() ?? path,
  isGit: false,
  gitBranch: null,
  gitRoot: null,
  available: true,
});

function groupWorkspace(): Workspace {
  return {
    ...folder(GROUP_ID),
    name: "team",
    path: ALPHA,
    kind: "workspace",
    specPath: SPEC,
    roots: [root(ALPHA), root(BETA)],
  };
}

function specWith(paths: string[]): WorkspaceSpec {
  return {
    folders: paths.map((path) => ({ path, name: path.split("/").pop() ?? path })),
    skipped: 0,
    specPath: SPEC,
  };
}

/** A store with the workspace and group slices, plus the fields they read. */
function storeWith(initial: Partial<AppState>) {
  let state = {} as AppState;
  const set = (partial: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
    state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
  };
  const get = () => state;
  state = {
    ...createWorkspaceSlice(set as never, get as never, {} as never),
    ...createWorkspaceGroupSlice(set as never, get as never, {} as never),
    workspaces: [],
    tabs: [],
    expanded: {},
    activeWorkspaceId: null,
    activeTabId: null,
    activeTabByWorkspace: {},
    drafts: {},
    reading: {},
    rootGitInfo: {},
    rootGitStatus: {},
    fsRevision: {},
    refreshToken: 0,
    compareSelection: null,
    welcomeOpen: false,
    settings: { language: "en" } as AppState["settings"],
    refreshGit: async (workspaceId?: string) => {
      refreshCalls.push(workspaceId);
    },
    ...initial,
  } as unknown as AppState;
  return {
    state: () => state,
    remove: (id: string) => state.removeWorkspace(id),
    addWorkspace: (path: string) => state.addWorkspace(path),
    removeRoot: (workspaceId: string, rootId: string) =>
      state.removeRootFromWorkspace(workspaceId, rootId),
    reload: (workspaceId: string) => state.reloadWorkspaceSpec(workspaceId),
  };
}

test("removing the last workspace opens Welcome", async () => {
  const store = storeWith({ workspaces: [folder("/a")], activeWorkspaceId: "/a", welcomeOpen: false });
  await store.remove("/a");
  assert.equal(store.state().welcomeOpen, true);
  assert.equal(store.state().workspaces.length, 0);
  assert.equal(confirmMessages.length, 0, "no dirty tabs, no discard question");
});

test("removing a row on an open Welcome keeps Welcome open", async () => {
  const store = storeWith({ workspaces: [folder("/a"), folder("/b")], activeWorkspaceId: "/a", welcomeOpen: true });
  await store.remove("/b");
  assert.equal(store.state().welcomeOpen, true);
  assert.equal(store.state().activeWorkspaceId, "/a");
});

test("removing from the switcher or sidebar (Welcome closed) leaves Welcome closed", async () => {
  const store = storeWith({ workspaces: [folder("/a"), folder("/b")], activeWorkspaceId: "/a", welcomeOpen: false });
  await store.remove("/a");
  assert.equal(store.state().welcomeOpen, false);
  assert.equal(store.state().activeWorkspaceId, "/b");
});

test("removing a workspace with an unsaved tab asks first and keeps everything when declined", async () => {
  const dirty = fileTab("file:/a/notes.md", "/a", "/a/notes.md", { dirty: true });
  const store = storeWith({
    workspaces: [folder("/a"), folder("/b")],
    tabs: [dirty],
    activeWorkspaceId: "/a",
    activeTabId: dirty.id,
    activeTabByWorkspace: { "/a": dirty.id },
    drafts: { [dirty.id]: "unsaved text" },
  });
  confirmAnswer = false;
  await store.remove("/a");
  assert.equal(confirmMessages.length, 1);
  assert.match(confirmMessages[0], /notes\.md/);
  assert.deepEqual(store.state().workspaces.map((item) => item.id), ["/a", "/b"]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [dirty.id]);
  assert.equal(store.state().drafts[dirty.id], "unsaved text");
  assert.equal(store.state().activeWorkspaceId, "/a");
  assert.equal(store.state().activeTabId, dirty.id);
});

test("removing a workspace after confirming discard closes its tabs and drops their drafts", async () => {
  const dirtyA = fileTab("file:/a/notes.md", "/a", "/a/notes.md", { dirty: true });
  const cleanB = fileTab("file:/b/readme.md", "/b", "/b/readme.md");
  const store = storeWith({
    workspaces: [folder("/a"), folder("/b")],
    tabs: [dirtyA, cleanB],
    activeWorkspaceId: "/a",
    activeTabId: dirtyA.id,
    activeTabByWorkspace: { "/a": dirtyA.id, "/b": cleanB.id },
    drafts: { [dirtyA.id]: "unsaved text" },
  });
  confirmAnswer = true;
  await store.remove("/a");
  assert.equal(confirmMessages.length, 1);
  assert.deepEqual(store.state().workspaces.map((item) => item.id), ["/b"]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [cleanB.id]);
  assert.deepEqual(Object.keys(store.state().drafts), []);
  assert.equal(store.state().activeWorkspaceId, "/b");
  assert.equal(store.state().activeTabId, cleanB.id);
  assert.deepEqual(store.state().activeTabByWorkspace, { "/b": cleanB.id });
});

test("removing a workspace whose tabs are clean does not open the discard confirmation", async () => {
  const clean = fileTab("file:/a/readme.md", "/a", "/a/readme.md");
  const store = storeWith({
    workspaces: [folder("/a"), folder("/b")],
    tabs: [clean],
    activeWorkspaceId: "/a",
    activeTabId: clean.id,
    activeTabByWorkspace: { "/a": clean.id },
  });
  await store.remove("/a");
  assert.equal(confirmMessages.length, 0);
  assert.deepEqual(store.state().tabs, []);
  assert.equal(store.state().activeWorkspaceId, "/b");
});

test("removing a workspace does not ask about an unsaved tab in another workspace", async () => {
  const dirtyB = fileTab("file:/b/notes.md", "/b", "/b/notes.md", { dirty: true });
  const store = storeWith({
    workspaces: [folder("/a"), folder("/b")],
    tabs: [dirtyB],
    activeWorkspaceId: "/a",
    drafts: { [dirtyB.id]: "other unsaved text" },
  });
  await store.remove("/a");
  assert.equal(confirmMessages.length, 0);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [dirtyB.id]);
  assert.equal(store.state().drafts[dirtyB.id], "other unsaved text");
});

test("removing a root with an unsaved tab asks first and leaves the spec and state alone when declined", async () => {
  const dirtyA = fileTab(`file:${ALPHA}/a.ts`, GROUP_ID, `${ALPHA}/a.ts`, { dirty: true });
  const cleanB = fileTab(`file:${BETA}/b.ts`, GROUP_ID, `${BETA}/b.ts`);
  testWindow.__lumeMockOpen = { specFiles: { [SPEC]: specWith([ALPHA, BETA]) } };
  const store = storeWith({
    workspaces: [groupWorkspace()],
    tabs: [dirtyA, cleanB],
    activeWorkspaceId: GROUP_ID,
    activeTabId: dirtyA.id,
    activeTabByWorkspace: { [GROUP_ID]: dirtyA.id },
    drafts: { [dirtyA.id]: "unsaved text" },
  });
  confirmAnswer = false;
  await store.removeRoot(GROUP_ID, ALPHA);
  assert.equal(confirmMessages.length, 1);
  assert.deepEqual(store.state().workspaces[0].roots?.map((item) => item.path), [ALPHA, BETA]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [dirtyA.id, cleanB.id]);
  assert.equal(store.state().drafts[dirtyA.id], "unsaved text");
  assert.equal(store.state().activeTabId, dirtyA.id);
  assert.equal(store.state().workspaceManage, null);
  assert.deepEqual(refreshCalls, []);
  assert.deepEqual(testWindow.__lumeMockOpen?.specFiles?.[SPEC]?.folders.map((item) => item.path), [ALPHA, BETA]);
});

test("removing a root after confirming discard closes its tabs and updates the spec", async () => {
  const dirtyA = fileTab(`file:${ALPHA}/a.ts`, GROUP_ID, `${ALPHA}/a.ts`, { dirty: true });
  const cleanB = fileTab(`file:${BETA}/b.ts`, GROUP_ID, `${BETA}/b.ts`);
  testWindow.__lumeMockOpen = { specFiles: { [SPEC]: specWith([ALPHA, BETA]) } };
  const store = storeWith({
    workspaces: [groupWorkspace()],
    tabs: [dirtyA, cleanB],
    activeWorkspaceId: GROUP_ID,
    activeTabId: dirtyA.id,
    activeTabByWorkspace: { [GROUP_ID]: dirtyA.id },
    drafts: { [dirtyA.id]: "unsaved text" },
  });
  confirmAnswer = true;
  await store.removeRoot(GROUP_ID, ALPHA);
  assert.equal(confirmMessages.length, 1);
  assert.deepEqual(store.state().workspaces[0].roots?.map((item) => item.path), [BETA]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [cleanB.id]);
  assert.deepEqual(Object.keys(store.state().drafts), []);
  assert.equal(store.state().activeTabId, cleanB.id);
  assert.equal(store.state().activeTabByWorkspace[GROUP_ID], cleanB.id);
  assert.equal(store.state().workspaceManage?.kind, "root-removed");
  assert.deepEqual(refreshCalls, [GROUP_ID]);
  assert.deepEqual(testWindow.__lumeMockOpen?.specFiles?.[SPEC]?.folders.map((item) => item.path), [BETA]);
});

test("removing a root does not ask about a dirty tab under a root that stays", async () => {
  const cleanA = fileTab(`file:${ALPHA}/a.ts`, GROUP_ID, `${ALPHA}/a.ts`);
  const dirtyB = fileTab(`file:${BETA}/b.ts`, GROUP_ID, `${BETA}/b.ts`, { dirty: true });
  testWindow.__lumeMockOpen = { specFiles: { [SPEC]: specWith([ALPHA, BETA]) } };
  const store = storeWith({
    workspaces: [groupWorkspace()],
    tabs: [cleanA, dirtyB],
    activeWorkspaceId: GROUP_ID,
    activeTabId: dirtyB.id,
    activeTabByWorkspace: { [GROUP_ID]: dirtyB.id },
    drafts: { [dirtyB.id]: "unsaved text" },
  });
  await store.removeRoot(GROUP_ID, ALPHA);
  assert.equal(confirmMessages.length, 0);
  assert.deepEqual(store.state().workspaces[0].roots?.map((item) => item.path), [BETA]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [dirtyB.id]);
  assert.equal(store.state().drafts[dirtyB.id], "unsaved text");
  assert.equal(store.state().activeTabId, dirtyB.id);
});

test("reloading a spec with an unsaved tab in a removed root asks first and aborts when declined", async () => {
  const cleanA = fileTab(`file:${ALPHA}/a.ts`, GROUP_ID, `${ALPHA}/a.ts`);
  const dirtyB = fileTab(`file:${BETA}/b.ts`, GROUP_ID, `${BETA}/b.ts`, { dirty: true });
  testWindow.__lumeMockOpen = { specFiles: { [SPEC]: specWith([ALPHA]) } };
  const store = storeWith({
    workspaces: [groupWorkspace()],
    tabs: [cleanA, dirtyB],
    activeWorkspaceId: GROUP_ID,
    activeTabId: dirtyB.id,
    activeTabByWorkspace: { [GROUP_ID]: dirtyB.id },
    drafts: { [dirtyB.id]: "unsaved text" },
  });
  confirmAnswer = false;
  await store.reload(GROUP_ID);
  assert.equal(confirmMessages.length, 1);
  assert.deepEqual(store.state().workspaces[0].roots?.map((item) => item.path), [ALPHA, BETA]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [cleanA.id, dirtyB.id]);
  assert.equal(store.state().drafts[dirtyB.id], "unsaved text");
  assert.equal(store.state().activeTabId, dirtyB.id);
  assert.equal(store.state().workspaceManage, null);
  assert.deepEqual(refreshCalls, []);
});

test("reloading a spec after confirming discard applies the roots and closes the stale dirty tab", async () => {
  const cleanA = fileTab(`file:${ALPHA}/a.ts`, GROUP_ID, `${ALPHA}/a.ts`);
  const dirtyB = fileTab(`file:${BETA}/b.ts`, GROUP_ID, `${BETA}/b.ts`, { dirty: true });
  testWindow.__lumeMockOpen = { specFiles: { [SPEC]: specWith([ALPHA]) } };
  const store = storeWith({
    workspaces: [groupWorkspace()],
    tabs: [cleanA, dirtyB],
    activeWorkspaceId: GROUP_ID,
    activeTabId: dirtyB.id,
    activeTabByWorkspace: { [GROUP_ID]: dirtyB.id },
    drafts: { [dirtyB.id]: "unsaved text" },
  });
  confirmAnswer = true;
  await store.reload(GROUP_ID);
  assert.equal(confirmMessages.length, 1);
  assert.deepEqual(store.state().workspaces[0].roots?.map((item) => item.path), [ALPHA]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [cleanA.id]);
  assert.deepEqual(Object.keys(store.state().drafts), []);
  assert.equal(store.state().activeTabId, cleanA.id);
  assert.equal(store.state().activeTabByWorkspace[GROUP_ID], cleanA.id);
  assert.equal(store.state().workspaceManage?.kind, "reloaded");
  assert.equal(store.state().workspaceManage?.removed, 1);
  assert.deepEqual(refreshCalls, [GROUP_ID]);
});

test("reloading a spec does not ask about a dirty tab under a root that survives", async () => {
  const dirtyA = fileTab(`file:${ALPHA}/a.ts`, GROUP_ID, `${ALPHA}/a.ts`, { dirty: true });
  const cleanB = fileTab(`file:${BETA}/b.ts`, GROUP_ID, `${BETA}/b.ts`);
  testWindow.__lumeMockOpen = { specFiles: { [SPEC]: specWith([ALPHA]) } };
  const store = storeWith({
    workspaces: [groupWorkspace()],
    tabs: [dirtyA, cleanB],
    activeWorkspaceId: GROUP_ID,
    activeTabId: dirtyA.id,
    activeTabByWorkspace: { [GROUP_ID]: dirtyA.id },
    drafts: { [dirtyA.id]: "unsaved text" },
  });
  await store.reload(GROUP_ID);
  assert.equal(confirmMessages.length, 0);
  assert.deepEqual(store.state().workspaces[0].roots?.map((item) => item.path), [ALPHA]);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [dirtyA.id]);
  assert.equal(store.state().drafts[dirtyA.id], "unsaved text");
  assert.equal(store.state().activeTabId, dirtyA.id);
});

test("adding a folder while another workspace's tab is open clears activeTabId for the new workspace", async () => {
  const oldTab = fileTab(`file:${ATLAS}/README.md`, ATLAS, `${ATLAS}/README.md`);
  const store = storeWith({
    workspaces: [folder(ATLAS)],
    tabs: [oldTab],
    activeWorkspaceId: ATLAS,
    activeTabId: oldTab.id,
    activeTabByWorkspace: { [ATLAS]: oldTab.id },
  });
  const opened = await store.addWorkspace(NEW_FOLDER);
  assert.ok(opened);
  assert.equal(opened.id, NEW_FOLDER);
  assert.equal(store.state().activeWorkspaceId, NEW_FOLDER);
  assert.equal(store.state().activeTabId, null, "the new workspace has no tab to activate");
  assert.notEqual(store.state().activeTabId, oldTab.id);
  assert.equal(store.state().welcomeOpen, false);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [oldTab.id]);
  assert.deepEqual(store.state().activeTabByWorkspace, { [ATLAS]: oldTab.id });
});

test("adding an existing workspace switches to it and activates its tab", async () => {
  const tabA = fileTab(`file:${ATLAS}/README.md`, ATLAS, `${ATLAS}/README.md`);
  const tabB = fileTab(`file:${BETA}/b.ts`, BETA, `${BETA}/b.ts`);
  const store = storeWith({
    workspaces: [folder(ATLAS), folder(BETA)],
    tabs: [tabA, tabB],
    activeWorkspaceId: ATLAS,
    activeTabId: tabA.id,
    activeTabByWorkspace: { [ATLAS]: tabA.id, [BETA]: tabB.id },
  });
  const opened = await store.addWorkspace(BETA);
  assert.ok(opened);
  assert.equal(store.state().activeWorkspaceId, BETA);
  assert.equal(store.state().activeTabId, tabB.id);
  assert.deepEqual(store.state().tabs.map((tab) => tab.id), [tabA.id, tabB.id]);
});

test("adding a new git folder starts its git refresh once", async () => {
  const oldTab = fileTab(`file:${ATLAS}/README.md`, ATLAS, `${ATLAS}/README.md`);
  const store = storeWith({
    workspaces: [folder(ATLAS)],
    tabs: [oldTab],
    activeWorkspaceId: ATLAS,
    activeTabId: oldTab.id,
    activeTabByWorkspace: { [ATLAS]: oldTab.id },
  });
  const opened = await store.addWorkspace(GIT_FOLDER);
  assert.ok(opened);
  assert.equal(store.state().activeWorkspaceId, GIT_FOLDER);
  assert.equal(store.state().activeTabId, null);
  assert.equal((store.state().workspaces.find((item) => item.id === GIT_FOLDER)?.roots?.length ?? 0), 1);
  assert.deepEqual(refreshCalls, [GIT_FOLDER]);
});
