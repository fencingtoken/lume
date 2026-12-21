import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  RECENT_KEY,
  RECENT_LIMIT,
  readRecentBranches,
  recentRepoKey,
  rememberSwitch,
} from "./recentBranches";
import type { GitWorktree } from "@/types";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

const memory = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", { value: memory, configurable: true, writable: true });

beforeEach(() => memory.clear());

function worktree(path: string, isMain: boolean, branch: string | null): GitWorktree {
  return { path, name: path.split("/").pop() ?? path, branch, head: "abc1234", isCurrent: false, isMain, dirty: false };
}

test("every worktree of a repository shares one recent list", () => {
  const worktrees = [worktree("/repo/wt-a", false, "a"), worktree("/repo", true, "main")];
  assert.equal(recentRepoKey(worktrees, "/repo/wt-a"), "/repo");
  // A switch in the linked worktree is remembered under the main worktree path.
  rememberSwitch("/repo", "main", "feature");
  assert.deepEqual(readRecentBranches("/repo"), ["feature", "main"]);
  // The same list is visible from another worktree (it asks with the same key).
  assert.deepEqual(readRecentBranches(recentRepoKey(worktrees, "/repo/wt-b")), ["feature", "main"]);
  // Only one entry in storage, not one per checkout.
  assert.deepEqual(Object.keys(JSON.parse(memory.getItem(RECENT_KEY)!)), ["/repo"]);
});

test("previous v2 lists keyed by a linked worktree path are folded in and migrated", () => {
  // A v2 store written before the repository key existed: one list per path.
  memory.setItem(
    RECENT_KEY,
    JSON.stringify({
      "/repo": ["main"],
      "/repo/wt-a": ["wt-branch", "main"],
      "/repo/wt-b": ["other", "wt-branch"],
      "/other": ["x"],
    }),
  );
  const legacy = ["/repo", "/repo/wt-a", "/repo/wt-b"];
  // Newest list first, deduplicated, main's own list leads.
  assert.deepEqual(readRecentBranches("/repo", legacy), ["main", "wt-branch", "other"]);
  // Remembering a switch rewrites the repository key and drops the per-path copies.
  const names = rememberSwitch("/repo", "wt-branch", "main", legacy);
  assert.deepEqual(names, ["main", "wt-branch", "other"]);
  assert.deepEqual(Object.keys(JSON.parse(memory.getItem(RECENT_KEY)!)).sort(), ["/other", "/repo"]);
  assert.deepEqual(JSON.parse(memory.getItem(RECENT_KEY)!)["/other"], ["x"]);
  assert.deepEqual(readRecentBranches("/repo", legacy), ["main", "wt-branch", "other"]);
});

test("a fallback without a worktree list keeps the old path key", () => {
  assert.equal(recentRepoKey(undefined, "/repo"), "/repo");
  assert.equal(recentRepoKey([], "/repo"), "/repo");
  assert.equal(recentRepoKey(undefined, null), null);
  rememberSwitch("/repo", null, "main");
  assert.deepEqual(readRecentBranches("/repo"), ["main"]);
});

test("list stays capped and corrupt storage reads as empty", () => {
  for (let index = 0; index < RECENT_LIMIT + 4; index += 1) {
    rememberSwitch("/repo", null, "b" + index);
  }
  const list = readRecentBranches("/repo");
  assert.equal(list.length, RECENT_LIMIT + 1);
  assert.equal(list[0], "b" + (RECENT_LIMIT + 3));
  memory.setItem(RECENT_KEY, "{not json");
  assert.deepEqual(readRecentBranches("/repo"), []);
  memory.setItem(RECENT_KEY, JSON.stringify({ "/repo": [1, "ok", null] }));
  assert.deepEqual(readRecentBranches("/repo"), ["ok"]);
});
