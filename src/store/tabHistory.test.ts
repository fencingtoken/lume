import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLOSED_TABS_LIMIT,
  TAB_MRU_LIMIT,
  closedTabOf,
  mruOrder,
  nextActiveAfterClose,
  popClosed,
  pruneMru,
  pushClosed,
  relativeTabId,
  tabIdForDigit,
  touchMru,
  type ClosedTab,
} from "./tabHistory";
import type { Tab } from "@/types";

const tab = (id: string, workspaceId = "w1", extra: Partial<Tab> = {}): Tab => ({
  id,
  workspaceId,
  target: { kind: "file", path: "/w/" + id, relPath: id },
  title: id,
  subtitle: "",
  preview: false,
  revealToken: 0,
  ...extra,
});

test("touchMru moves an id to the front and caps the list", () => {
  assert.deepEqual(touchMru([], "a"), ["a"]);
  assert.deepEqual(touchMru(["a", "b"], "c"), ["c", "a", "b"]);
  assert.deepEqual(touchMru(["a", "b", "c"], "b"), ["b", "a", "c"]);
  // Already in front: no new array (cheap re-renders rely on identity).
  const front = ["a", "b"];
  assert.equal(touchMru(front, "a"), front);
  const long = Array.from({ length: TAB_MRU_LIMIT + 5 }, (_, index) => "t" + index);
  const capped = touchMru(long, "fresh");
  assert.equal(capped.length, TAB_MRU_LIMIT);
  assert.equal(capped[0], "fresh");
});

test("pruneMru forgets closed tabs and keeps identity when nothing changed", () => {
  const mru = ["a", "b", "c"];
  assert.equal(pruneMru(mru, new Set(["a", "b", "c"])), mru);
  assert.deepEqual(pruneMru(mru, new Set(["a", "c"])), ["a", "c"]);
});

test("mruOrder puts visited tabs first, then never-visited tabs in bar order", () => {
  const tabs = [tab("a"), tab("b"), tab("c"), tab("d")];
  assert.deepEqual(
    mruOrder(tabs, ["c", "a"]).map((item) => item.id),
    ["c", "a", "b", "d"],
  );
  // Stale ids in the MRU list are ignored.
  assert.deepEqual(
    mruOrder(tabs, ["gone", "d"]).map((item) => item.id),
    ["d", "a", "b", "c"],
  );
});

test("nextActiveAfterClose prefers the most recently used survivor", () => {
  const tabs = [tab("a"), tab("b"), tab("c")];
  // MRU: a, c, b. Closing a must focus c (the MRU survivor), not the right
  // neighbour b.
  assert.equal(nextActiveAfterClose(tabs, new Set(["a"]), ["a", "c", "b"]), "c");
  // Nothing left: no tab to focus.
  assert.equal(nextActiveAfterClose(tabs, new Set(["a", "b", "c"]), ["a", "b", "c"]), null);
});

test("nextActiveAfterClose falls back to neighbours and honours avoid", () => {
  const tabs = [tab("a"), tab("b"), tab("c")];
  // No MRU knowledge: right neighbour first, then left (skipping the avoided
  // split-pane tab when there is another survivor).
  assert.equal(nextActiveAfterClose(tabs, new Set(["b"]), []), "c");
  assert.equal(nextActiveAfterClose(tabs, new Set(["c"]), []), "b");
  assert.equal(nextActiveAfterClose(tabs, new Set(["a"]), ["a", "b"], "b"), "c");
  assert.equal(nextActiveAfterClose(tabs, new Set(["a", "b"]), ["a"], "b"), "c");
});

test("closedTabOf drops a file jump target but keeps the view-relevant flags", () => {
  const file = tab("a", "w1", {
    target: { kind: "file", path: "/w/a.ts", relPath: "a.ts", line: 12, column: 3 },
    preview: true,
    external: true,
    outside: true,
  });
  const entry = closedTabOf(file, 4);
  assert.equal(entry.index, 4);
  assert.equal(entry.preview, true);
  assert.equal(entry.external, true);
  assert.equal(entry.outside, true);
  assert.deepEqual(entry.target, { kind: "file", path: "/w/a.ts", relPath: "a.ts", line: undefined, column: undefined });
});

test("pushClosed appends and keeps the newest entries", () => {
  const entry = (workspaceId: string): ClosedTab => ({
    workspaceId,
    target: { kind: "file", path: "/w/" + workspaceId, relPath: workspaceId },
    index: 0,
    preview: false,
  });
  assert.equal(pushClosed([], []).length, 0);
  const stack = pushClosed([], [entry("a"), entry("b")]);
  assert.deepEqual(stack.map((item) => item.workspaceId), ["a", "b"]);
  const many = Array.from({ length: CLOSED_TABS_LIMIT + 3 }, (_, index) => entry("w" + index));
  const capped = pushClosed([], many);
  assert.equal(capped.length, CLOSED_TABS_LIMIT);
  assert.equal(capped[capped.length - 1]?.workspaceId, "w" + (many.length - 1));
});

test("popClosed walks back, skips tabs that are open again and filters by workspace", () => {
  const entry = (workspaceId: string, path: string): ClosedTab => ({
    workspaceId,
    target: { kind: "file", path, relPath: path },
    index: 0,
    preview: false,
  });
  const stack = [entry("w1", "a"), entry("w2", "b"), entry("w1", "c"), entry("w1", "d")];
  const first = popClosed(stack, "w1", () => false);
  assert.equal(first.entry?.target.kind === "file" ? first.entry.target.path : null, "d");
  assert.deepEqual(first.stack.map((item) => item.target.kind === "file" && item.target.path), ["a", "b", "c"]);
  // "c" is open again: it is dropped and "a" comes back.
  // "c" is open again: it is dropped on the way to the next closed tab ("a").
  const second = popClosed(first.stack, "w1", (item) => item.target.kind === "file" && item.target.path === "c");
  assert.equal(second.entry?.target.kind === "file" ? second.entry.target.path : null, "a");
  assert.deepEqual(second.stack.map((item) => item.target.kind === "file" && item.target.path), ["b"]);
  // Every remaining entry is open again: nothing to reopen, stack drained.
  const third = popClosed(second.stack, "w1", () => true);
  assert.equal(third.entry, null);
  assert.deepEqual(third.stack.map((item) => item.target.kind === "file" && item.target.path), ["b"]);
});

test("relativeTabId wraps in both directions", () => {
  const tabs = [tab("a"), tab("b"), tab("c")];
  assert.equal(relativeTabId(tabs, "b", 1), "c");
  assert.equal(relativeTabId(tabs, "c", 1), "a");
  assert.equal(relativeTabId(tabs, "a", -1), "c");
  // Unknown active tab: the first (or last) tab.
  assert.equal(relativeTabId(tabs, null, 1), "a");
  assert.equal(relativeTabId(tabs, null, -1), "c");
  assert.equal(relativeTabId([], "a", 1), null);
});

test("tabIdForDigit: 1..8 pick the nth tab, 9 picks the last", () => {
  const tabs = [tab("a"), tab("b"), tab("c")];
  assert.equal(tabIdForDigit(tabs, 1), "a");
  assert.equal(tabIdForDigit(tabs, 3), "c");
  assert.equal(tabIdForDigit(tabs, 4), null);
  assert.equal(tabIdForDigit(tabs, 9), "c");
  assert.equal(tabIdForDigit([], 9), null);
  assert.equal(tabIdForDigit(tabs, 0), null);
  assert.equal(tabIdForDigit(tabs, 1.5), null);
});
