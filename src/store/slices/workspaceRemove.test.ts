import { test } from "node:test";
import assert from "node:assert/strict";
import type { Workspace } from "@/types";
import type { AppState } from "@/store/appState";
import { createWorkspaceSlice } from "./workspace";

// removeWorkspace schedules a debounced state write; give it a timer host and
// cancel what it scheduled so the test process can exit.
const timers: ReturnType<typeof setTimeout>[] = [];
(globalThis as { window?: unknown }).window ??= {
  setTimeout: (fn: () => void, ms: number) => {
    const timer = setTimeout(() => undefined, ms);
    timers.push(timer);
    void fn;
    return timer;
  },
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
};
test.after(() => timers.forEach((timer) => clearTimeout(timer)));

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

/** A store with just the fields removeWorkspace reads and writes. */
function storeWith(initial: Partial<AppState>) {
  let state = {
    workspaces: [],
    tabs: [],
    expanded: {},
    activeWorkspaceId: null,
    activeTabId: null,
    activeTabByWorkspace: {},
    drafts: {},
    compareSelection: null,
    welcomeOpen: false,
    ...initial,
  } as unknown as AppState;
  const set = (partial: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
    state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
  };
  const get = () => state;
  const slice = createWorkspaceSlice(set as never, get as never, {} as never);
  return { remove: (id: string) => slice.removeWorkspace(id), state: () => state };
}

test("removing the last workspace opens Welcome", () => {
  const store = storeWith({ workspaces: [folder("/a")], activeWorkspaceId: "/a", welcomeOpen: false });
  store.remove("/a");
  assert.equal(store.state().welcomeOpen, true);
  assert.equal(store.state().workspaces.length, 0);
});

test("removing a row on an open Welcome keeps Welcome open", () => {
  const store = storeWith({ workspaces: [folder("/a"), folder("/b")], activeWorkspaceId: "/a", welcomeOpen: true });
  store.remove("/b");
  assert.equal(store.state().welcomeOpen, true);
  assert.equal(store.state().activeWorkspaceId, "/a");
});

test("removing from the switcher or sidebar (Welcome closed) leaves Welcome closed", () => {
  const store = storeWith({ workspaces: [folder("/a"), folder("/b")], activeWorkspaceId: "/a", welcomeOpen: false });
  store.remove("/a");
  assert.equal(store.state().welcomeOpen, false);
  assert.equal(store.state().activeWorkspaceId, "/b");
});
