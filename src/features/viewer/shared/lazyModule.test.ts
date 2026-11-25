import { test } from "node:test";
import assert from "node:assert/strict";
import { createModuleLoader, whenIdle } from "./lazyModule";

test("a module loader imports once and exposes the value synchronously", async () => {
  let calls = 0;
  const loader = createModuleLoader(async () => {
    calls += 1;
    return "viewer";
  });
  assert.equal(loader.peek(), null);
  const [first, second] = await Promise.all([loader.load(), loader.load()]);
  assert.equal(first, "viewer");
  assert.equal(second, "viewer");
  assert.equal(calls, 1);
  assert.equal(loader.peek(), "viewer");
  assert.equal(await loader.load(), "viewer");
  assert.equal(calls, 1);
});

test("a failed import is not cached, so a later mount can retry", async () => {
  let calls = 0;
  const loader = createModuleLoader(async () => {
    calls += 1;
    if (calls === 1) throw new Error("chunk missing");
    return 42;
  });
  await assert.rejects(loader.load(), /chunk missing/);
  assert.equal(loader.peek(), null);
  assert.equal(await loader.load(), 42);
  assert.equal(loader.peek(), 42);
  assert.equal(calls, 2);
});

test("idle tasks run once and can be cancelled", async () => {
  let ran = 0;
  whenIdle(() => {
    ran += 1;
  }, 10);
  const cancel = whenIdle(() => {
    ran += 100;
  }, 10);
  cancel();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(ran, 1);
});
