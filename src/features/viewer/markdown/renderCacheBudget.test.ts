import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheEvictions, RENDER_CACHE_LIMITS } from "./renderCacheBudget";

const entries = (...sizes: number[]) => sizes.map((size, index) => ({ key: "d" + index, size }));
const limits = { maxEntries: 8, maxElements: 60_000 };

test("small documents: up to 8 entries, least recently used first", () => {
  assert.deepEqual(cacheEvictions(entries(100, 100, 100), limits), []);
  assert.deepEqual(cacheEvictions(entries(...Array(8).fill(500)), limits), []);
  assert.deepEqual(cacheEvictions(entries(...Array(10).fill(500)), limits), ["d0", "d1"]);
});

test("the element budget evicts the oldest until the rest fits", () => {
  // 20k + 20k + 25k = 65k > 60k: the oldest goes.
  assert.deepEqual(cacheEvictions(entries(20_000, 20_000, 25_000), limits), ["d0"]);
  // Exactly at the budget stays.
  assert.deepEqual(cacheEvictions(entries(20_000, 20_000, 20_000), limits), []);
  // Two 200 KB documents (~27k elements each) fit; a third pushes the oldest out.
  assert.deepEqual(cacheEvictions(entries(26_797, 26_797), limits), []);
  assert.deepEqual(cacheEvictions(entries(26_797, 26_797, 26_797), limits), ["d0"]);
  // Small entries go before the most recent one is touched.
  assert.deepEqual(cacheEvictions(entries(1_000, 2_000, 58_500), limits), ["d0", "d1"]);
});

test("only the most recently used large document is kept", () => {
  // 31k is over half the budget: the older large one goes even though the
  // total would fit with small entries around.
  assert.deepEqual(cacheEvictions(entries(31_000, 500, 31_000), limits), ["d0"]);
  // A large one followed by small documents stays while the total fits.
  assert.deepEqual(cacheEvictions(entries(500, 31_000, 500, 500), limits), []);
  // A large document over the whole budget stays if it is the newest...
  assert.deepEqual(cacheEvictions(entries(500, 500, 90_000), limits), ["d0", "d1"]);
  // ...and is evicted once something newer is opened.
  assert.deepEqual(cacheEvictions(entries(90_000, 500), limits), ["d0"]);
});

test("the newest entry is never evicted; empty input is fine", () => {
  assert.deepEqual(cacheEvictions([], limits), []);
  assert.deepEqual(cacheEvictions(entries(200_000), limits), []);
  assert.deepEqual(cacheEvictions(entries(500), { maxEntries: 0, maxElements: 0 }), []);
});

test("defaults are 8 entries and 60k elements", () => {
  assert.deepEqual(RENDER_CACHE_LIMITS, { maxEntries: 8, maxElements: 60_000 });
});
