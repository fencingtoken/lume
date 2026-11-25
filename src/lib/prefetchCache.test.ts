import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrefetchCache } from "./prefetchCache";

function clock(start = 1_000) {
  let time = start;
  return {
    now: () => time,
    advance(ms: number) {
      time += ms;
    },
  };
}

test("concurrent loads share one request and the value is handed over once", async () => {
  const time = clock();
  const cache = createPrefetchCache<string>({ ttlMs: 8000, maxEntries: 4, now: time.now });
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return "body";
  };
  const [first, second] = await Promise.all([cache.load("/a", loader), cache.load("/a", loader)]);
  assert.equal(first, "body");
  assert.equal(second, "body");
  assert.equal(calls, 1);
  // A fresh value is served without another read.
  assert.equal(await cache.load("/a", loader), "body");
  assert.equal(calls, 1);
  assert.equal(cache.take("/a"), "body");
  assert.equal(cache.take("/a"), null);
});

test("expired values are neither served nor handed over", async () => {
  const time = clock();
  const cache = createPrefetchCache<number>({ ttlMs: 100, maxEntries: 4, now: time.now });
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return calls;
  };
  assert.equal(await cache.load("/a", loader), 1);
  time.advance(100);
  assert.equal(await cache.load("/a", loader), 2);
  time.advance(150);
  assert.equal(cache.take("/a"), null);
});

test("unconsumed values do not accumulate", async () => {
  const time = clock();
  const cache = createPrefetchCache<string>({ ttlMs: 100, maxEntries: 3, now: time.now });
  for (const key of ["/1", "/2", "/3", "/4", "/5"]) await cache.load(key, async () => key);
  // The cap keeps the most recent values.
  assert.equal(cache.size, 3);
  assert.equal(cache.take("/1"), null);
  assert.equal(cache.take("/5"), "/5");
  // Every store drops entries that expired in the meantime.
  time.advance(150);
  await cache.load("/6", async () => "/6");
  assert.equal(cache.size, 1);
});

test("a failed load is not cached and can be retried", async () => {
  const cache = createPrefetchCache<string>({ ttlMs: 8000, maxEntries: 4 });
  await assert.rejects(
    cache.load("/a", async () => {
      throw new Error("denied");
    }),
    /denied/,
  );
  assert.equal(cache.size, 0);
  assert.equal(await cache.load("/a", async () => "ok"), "ok");
});

test("invalidation drops cached values and keeps a running load out of the cache", async () => {
  const cache = createPrefetchCache<string>({ ttlMs: 8000, maxEntries: 4 });
  await cache.load("/ws/a.ts", async () => "old a");
  await cache.load("/ws/b.ts", async () => "old b");
  cache.invalidate((key) => key === "/ws/a.ts");
  assert.equal(cache.take("/ws/a.ts"), null);
  assert.equal(cache.take("/ws/b.ts"), "old b");

  let release: (value: string) => void = () => undefined;
  const running = cache.load("/ws/c.ts", () => new Promise<string>((resolve) => (release = resolve)));
  cache.invalidate(() => true);
  // A new load after the change must not join the stale request.
  const fresh = cache.load("/ws/c.ts", async () => "new c");
  release("old c");
  assert.equal(await running, "old c");
  assert.equal(await fresh, "new c");
  assert.equal(cache.take("/ws/c.ts"), "new c");
});
