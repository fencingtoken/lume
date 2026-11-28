import { test } from "node:test";
import assert from "node:assert/strict";
import {
  explorerFocusVersion,
  requestExplorerFocus,
  subscribeExplorerFocus,
  takeExplorerFocus,
  takeExplorerFocusRequest,
} from "./explorerFocus";

const rows = (...paths: string[]) => (path: string) => paths.includes(path);

test("a request is consumed once, by the tree that renders its row", () => {
  requestExplorerFocus("/ws/src/new.ts");
  assert.equal(takeExplorerFocus(rows("/other/new.ts")), null);
  assert.equal(takeExplorerFocus(rows("/ws/src/new.ts")), "/ws/src/new.ts");
  assert.equal(takeExplorerFocus(rows("/ws/src/new.ts")), null);
});

test("a request waits for its row without extending its expiry", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  requestExplorerFocus("/ws/hidden/file.ts");
  // The row is not listed yet: the request stays pending...
  t.mock.timers.tick(3_000);
  assert.equal(takeExplorerFocus(rows("/ws/a.ts")), null);
  assert.equal(takeExplorerFocus(rows("/ws/hidden/file.ts")), "/ws/hidden/file.ts");

  // ...but polling for a row that never appears does not keep it alive.
  requestExplorerFocus("/ws/hidden/file.ts");
  for (let step = 0; step < 5; step += 1) {
    t.mock.timers.tick(1_000);
    assert.equal(takeExplorerFocus(rows("/ws/a.ts")), null);
  }
  assert.equal(takeExplorerFocus(rows("/ws/hidden/file.ts")), null);
});

test("every request notifies the trees, so a listed row is taken at once", () => {
  takeExplorerFocus(() => true);
  let calls = 0;
  const stop = subscribeExplorerFocus(() => {
    calls += 1;
  });
  const before = explorerFocusVersion();
  requestExplorerFocus("/ws/a.ts", { keyboard: false });
  assert.equal(calls, 1);
  assert.notEqual(explorerFocusVersion(), before);
  assert.deepEqual(takeExplorerFocusRequest(rows("/ws/a.ts")), { path: "/ws/a.ts", keyboard: false });
  stop();
  requestExplorerFocus("/ws/b.ts");
  assert.equal(calls, 1);
  takeExplorerFocus(() => true);
});

test("following the active file never replaces a pending explicit request", () => {
  takeExplorerFocus(() => true);
  requestExplorerFocus("/ws/new.ts");
  requestExplorerFocus("/ws/active.ts", { keyboard: false });
  assert.deepEqual(takeExplorerFocusRequest(() => true), { path: "/ws/new.ts", keyboard: true });
  // With nothing explicit pending, a passive request goes through.
  requestExplorerFocus("/ws/active.ts", { keyboard: false });
  assert.deepEqual(takeExplorerFocusRequest(() => true), { path: "/ws/active.ts", keyboard: false });
});

test("a newer request replaces the pending one", () => {
  requestExplorerFocus("/ws/a.ts");
  requestExplorerFocus("/ws/b.ts");
  assert.equal(takeExplorerFocus(rows("/ws/a.ts")), null);
  assert.equal(takeExplorerFocus(rows("/ws/a.ts", "/ws/b.ts")), "/ws/b.ts");
});
