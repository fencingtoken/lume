import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VIEW_STATE_LIMIT,
  VIEW_STATE_MAX_AGE_MS,
  decodeViewStates,
  encodeViewStates,
  normalizeViewState,
  pruneViewStates,
  type SessionViewState,
  type ViewStateMap,
} from "./sessionViewState";

const state = (overrides: Partial<SessionViewState> = {}): SessionViewState => ({
  line: 12,
  column: 3,
  scrollTop: 480,
  folds: [],
  updatedAt: 1_000,
  ...overrides,
});

test("normalizeViewState accepts a complete record", () => {
  assert.deepEqual(normalizeViewState(state()), state());
  assert.deepEqual(
    normalizeViewState({
      line: 4,
      column: 1,
      scrollTop: 0,
      folds: [{ from: 2, to: 8 }],
      updatedAt: 5,
    }),
    { line: 4, column: 1, scrollTop: 0, folds: [{ from: 2, to: 8 }], updatedAt: 5 },
  );
});

test("normalizeViewState rejects a record with missing or absurd numbers", () => {
  assert.equal(normalizeViewState(null), null);
  assert.equal(normalizeViewState("nope"), null);
  assert.equal(normalizeViewState({ line: 0, column: 1, scrollTop: 0, updatedAt: 1 }), null);
  assert.equal(normalizeViewState({ line: 1, column: 0, scrollTop: 0, updatedAt: 1 }), null);
  assert.equal(normalizeViewState({ line: 1, column: 1, scrollTop: -2, updatedAt: 1 }), null);
  assert.equal(normalizeViewState({ line: 1, column: 1, scrollTop: 0, updatedAt: "x" }), null);
  assert.equal(normalizeViewState({ line: Number.NaN, column: 1, scrollTop: 0, updatedAt: 1 }), null);
});

test("folds are sorted, nested duplicates dropped and invalid ranges ignored", () => {
  const normalized = normalizeViewState(
    state({
      folds: [
        { from: 10, to: 14 },
        { from: 2, to: 8 },
        { from: 3, to: 5 },
        { from: 6, to: 6 },
        { from: "a", to: 3 },
        { from: 5, to: 9 },
      ] as SessionViewState["folds"],
    }),
  );
  assert.deepEqual(normalized?.folds, [
    { from: 2, to: 8 },
    { from: 5, to: 9 },
    { from: 10, to: 14 },
  ]);
  assert.deepEqual(normalizeViewState({ ...state(), folds: "nope" })?.folds, []);
});

test("decodeViewStates ignores broken JSON, non-objects and bad entries", () => {
  assert.deepEqual(decodeViewStates(null), {});
  assert.deepEqual(decodeViewStates("{"), {});
  assert.deepEqual(decodeViewStates("[]"), {});
  const raw = JSON.stringify({
    "/w/good.ts": state(),
    "/w/bad.ts": { line: 0 },
    relative: state(),
  });
  assert.deepEqual(Object.keys(decodeViewStates(raw)), ["/w/good.ts"]);
  assert.deepEqual(decodeViewStates(encodeViewStates({ "/w/a.ts": state() })), { "/w/a.ts": state() });
});

test("pruneViewStates expires old records and keeps the newest limit entries", () => {
  const now = 10 * VIEW_STATE_MAX_AGE_MS;
  const map: ViewStateMap = {
    "/old.ts": state({ updatedAt: now - VIEW_STATE_MAX_AGE_MS - 1 }),
    "/fresh.ts": state({ updatedAt: now - 10 }),
  };
  assert.deepEqual(Object.keys(pruneViewStates(map, now)), ["/fresh.ts"]);

  const crowded: ViewStateMap = {};
  for (let index = 0; index < VIEW_STATE_LIMIT + 5; index += 1) {
    crowded["/w/" + index + ".ts"] = state({ updatedAt: now - index });
  }
  const pruned = pruneViewStates(crowded, now);
  assert.equal(Object.keys(pruned).length, VIEW_STATE_LIMIT);
  assert.ok(pruned["/w/0.ts"]);
  assert.ok(!pruned["/w/" + VIEW_STATE_LIMIT + ".ts"]);

  // Nothing to prune: the same object comes back (callers skip the write).
  const unchanged: ViewStateMap = { "/a.ts": state({ updatedAt: now }) };
  assert.equal(pruneViewStates(unchanged, now), unchanged);
});
