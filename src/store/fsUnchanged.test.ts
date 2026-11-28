import { test } from "node:test";
import assert from "node:assert/strict";
import type { FileStat, Tab, Workspace } from "@/types";
import type { AppState } from "@/store/appState";
import { api } from "@/lib/ipc";
import { mockInvoke } from "@/mock";
import { createFsEventsSlice, unchangedSinceRead } from "./slices/fsEvents";

const stat = (mtime: number, size: number) => ({ mtime, size });

test("a disk stat equal to the recorded read is unchanged", () => {
  const tab = { savedMtime: 1000, readStat: stat(1000, 12) };
  assert.equal(unchangedSinceRead(tab, stat(1000, 12)), true);
});

test("a new mtime, a new size or a missing file is a change", () => {
  const tab = { savedMtime: 1000, readStat: stat(1000, 12) };
  assert.equal(unchangedSinceRead(tab, stat(1500, 12)), false);
  // Same millisecond, different size: another program wrote it.
  assert.equal(unchangedSinceRead(tab, stat(1000, 13)), false);
  assert.equal(unchangedSinceRead(tab, null), false);
});

test("without a read record, or after savedMtime moved on, nothing is assumed", () => {
  assert.equal(unchangedSinceRead({ savedMtime: 1000 }, stat(1000, 12)), false);
  // A save (or the capped re-check) moved savedMtime past the recorded read.
  assert.equal(unchangedSinceRead({ savedMtime: 2000, readStat: stat(1000, 12) }, stat(1000, 12)), false);
});

// applyFsChange against the browser mock's filesystem (fs_stat answers from it).
const ATLAS = "/Users/demo/atlas";
const README = ATLAS + "/README.md";

const workspace = {
  id: ATLAS,
  name: "atlas",
  path: ATLAS,
  kind: "folder",
  isGit: false,
  gitBranch: null,
  gitRoot: null,
  ignore: [],
  addedAt: 1,
  lastOpenedAt: 1,
  available: true,
} as unknown as Workspace;

function fileTab(extra: Partial<Tab>): Tab {
  return {
    id: "file:" + README,
    workspaceId: ATLAS,
    target: { kind: "file", path: README, relPath: "README.md" },
    title: "README.md",
    subtitle: "",
    preview: false,
    pinned: false,
    revealToken: 0,
    reloadToken: 0,
    ...extra,
  } as Tab;
}

function storeWith(tab: Tab) {
  let state = {
    workspaces: [workspace],
    tabs: [tab],
    settings: { autoRefresh: true },
    gitMetadataVersion: 0,
  } as unknown as AppState;
  const set = (partial: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
    state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
  };
  const get = () => state;
  const slice = createFsEventsSlice(set as never, get as never, undefined as never);
  state = { ...state, ...slice };
  return { get, change: () => get().applyFsChange({ workspace: ATLAS, paths: ["README.md"], kind: "modified" } as never) };
}

// Observe the probe's fs_stat call, so a test can wait for exactly that answer
// (and the store update that follows it) instead of a fixed delay.
const statPaths = api.statPaths;
let probes: Promise<unknown>[] = [];
api.statPaths = (paths) => {
  const answer = statPaths(paths);
  probes.push(answer);
  return answer;
};

async function probeSettled(): Promise<void> {
  assert.equal(probes.length, 1, "one stat probe");
  await probes[0].catch(() => undefined);
  probes = [];
  // settleUnchanged applies its verdict right after the awaited answer.
  await Promise.resolve();
}

async function diskStat(): Promise<FileStat> {
  const [disk] = await mockInvoke<(FileStat | null)[]>("fs_stat", { paths: [README] });
  assert.ok(disk, "mock README has a stat");
  return disk;
}

test("a batch for the version the tab already read does not reload it", async () => {
  const disk = await diskStat();
  const store = storeWith(fileTab({ savedMtime: disk.mtime, readStat: { mtime: disk.mtime, size: disk.size } }));
  store.change();
  await probeSettled();
  assert.equal(store.get().tabs[0].reloadToken, 0);
  assert.equal(store.get().fsNotice ?? null, null);
});

test("a batch after the disk moved on reloads the tab", async () => {
  const disk = await diskStat();
  // The tab read an older version (different mtime) of the file.
  const read = { mtime: disk.mtime - 1000, size: disk.size };
  const store = storeWith(fileTab({ savedMtime: read.mtime, readStat: read }));
  store.change();
  await probeSettled();
  assert.equal(store.get().tabs[0].reloadToken, 1);
  assert.equal(typeof store.get().fsNotice, "number");
});

test("a tab without a read record reloads at once, as before", () => {
  const store = storeWith(fileTab({ savedMtime: 1 }));
  store.change();
  assert.equal(store.get().tabs[0].reloadToken, 1);
  assert.equal(probes.length, 0, "no probe");
});

test("a dirty tab is flagged, never probed or reloaded", () => {
  const store = storeWith(fileTab({ dirty: true, savedMtime: 1, readStat: { mtime: 1, size: 1 } }));
  store.change();
  assert.equal(store.get().tabs[0].reloadToken, 0);
  assert.equal(store.get().tabs[0].externalChange, true);
  assert.equal(probes.length, 0, "no probe");
});
