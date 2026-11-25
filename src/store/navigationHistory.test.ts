import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMPTY_NAV_STACKS,
  NAV_HISTORY_LIMIT,
  dropNavPath,
  navigationHistory,
  recordNavigation,
  stepNavigation,
  type NavLocation,
} from "./navigationHistory";

const at = (path: string, line: number, column = 1): NavLocation => ({
  workspaceId: "ws",
  path,
  line,
  column,
});

test("back returns to the recorded place and parks the current one", () => {
  const stacks = recordNavigation(EMPTY_NAV_STACKS, at("/a.go", 10, 4));
  const step = stepNavigation(stacks, "back", at("/b.go", 3));
  assert.ok(step);
  assert.deepEqual(step.target, at("/a.go", 10, 4));
  assert.deepEqual(step.stacks.back, []);
  assert.deepEqual(step.stacks.forward, [at("/b.go", 3)]);

  const forward = stepNavigation(step.stacks, "forward", at("/a.go", 10, 4));
  assert.ok(forward);
  assert.deepEqual(forward.target, at("/b.go", 3));
  assert.deepEqual(forward.stacks.back, [at("/a.go", 10, 4)]);
  assert.deepEqual(forward.stacks.forward, []);
});

test("a new jump clears the forward branch", () => {
  let stacks = recordNavigation(EMPTY_NAV_STACKS, at("/a.go", 1));
  const step = stepNavigation(stacks, "back", at("/b.go", 2));
  assert.ok(step);
  stacks = recordNavigation(step.stacks, at("/a.go", 1));
  assert.deepEqual(stacks.forward, []);
});

test("entries on the current line are skipped", () => {
  let stacks = recordNavigation(EMPTY_NAV_STACKS, at("/a.go", 5));
  stacks = recordNavigation(stacks, at("/a.go", 9));
  const step = stepNavigation(stacks, "back", at("/a.go", 9, 12));
  assert.ok(step);
  assert.deepEqual(step.target, at("/a.go", 5));
  assert.equal(stepNavigation(EMPTY_NAV_STACKS, "back", at("/a.go", 1)), null);
  const only = recordNavigation(EMPTY_NAV_STACKS, at("/a.go", 3));
  assert.equal(stepNavigation(only, "back", at("/a.go", 3, 8)), null);
});

test("recording the same line twice keeps one entry with the newer column", () => {
  let stacks = recordNavigation(EMPTY_NAV_STACKS, at("/a.go", 7, 2));
  stacks = recordNavigation(stacks, at("/a.go", 7, 9));
  assert.deepEqual(stacks.back, [at("/a.go", 7, 9)]);
});

test("the stack is bounded and drops the oldest places", () => {
  let stacks = EMPTY_NAV_STACKS;
  for (let line = 1; line <= NAV_HISTORY_LIMIT + 5; line += 1) {
    stacks = recordNavigation(stacks, at("/a.go", line));
  }
  assert.equal(stacks.back.length, NAV_HISTORY_LIMIT);
  assert.equal(stacks.back[0].line, 6);
  assert.equal(stacks.back[stacks.back.length - 1].line, NAV_HISTORY_LIMIT + 5);
});

test("dropNavPath forgets a file in both directions", () => {
  const stacks = {
    back: [at("/gone.go", 1), at("/a.go", 2)],
    forward: [at("/gone.go", 3)],
  };
  const next = dropNavPath(stacks, "ws", "/gone.go");
  assert.deepEqual(next.back, [at("/a.go", 2)]);
  assert.deepEqual(next.forward, []);
});

test("the store keeps separate stacks per workspace", () => {
  const store = navigationHistory.getState();
  store.record({ workspaceId: "w1", path: "/x.go", line: 4 });
  store.record({ workspaceId: "w2", path: "/y.go", line: 8 });
  const current = { workspaceId: "w1", path: "/z.go", line: 1 };
  const target = navigationHistory.getState().step("w1", "back", current);
  assert.deepEqual(target, { workspaceId: "w1", path: "/x.go", line: 4 });
  assert.equal(navigationHistory.getState().stacks.w2.back.length, 1);
  assert.equal(navigationHistory.getState().step("w1", "back", null), null);
});
