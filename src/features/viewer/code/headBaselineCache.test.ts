import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineBytes, createSizedLru, headBaselineKey } from "./headBaselineCache";

test("the least recently used entry goes first when the count is exceeded", () => {
  const cache = createSizedLru<string>({ maxEntries: 2, maxBytes: 1000 });
  cache.set("a", "A", 1);
  cache.set("b", "B", 1);
  assert.equal(cache.get("a"), "A"); // a is now the most recent
  cache.set("c", "C", 1);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), "A");
  assert.equal(cache.get("c"), "C");
  assert.equal(cache.entries, 2);
});

test("the byte budget evicts old entries and refuses one oversized entry", () => {
  const cache = createSizedLru<string>({ maxEntries: 10, maxBytes: 100 });
  cache.set("a", "A", 40);
  cache.set("b", "B", 40);
  cache.set("c", "C", 40);
  assert.equal(cache.get("a"), undefined);
  assert.equal(cache.bytes, 80);
  cache.set("huge", "H", 101);
  assert.equal(cache.get("huge"), undefined);
  assert.equal(cache.bytes, 80, "a refused entry evicts nothing");
  // Replacing a key frees its old size first.
  cache.set("b", "B2", 10);
  assert.equal(cache.bytes, 50);
  assert.equal(cache.get("b"), "B2");
  cache.clear();
  assert.equal(cache.entries, 0);
  assert.equal(cache.bytes, 0);
});

test("keys pin the text to the HEAD commit and the root", () => {
  const first = headBaselineKey("/repo", "a".repeat(40), "src/a.ts");
  const moved = headBaselineKey("/repo", "b".repeat(40), "src/a.ts");
  const otherRoot = headBaselineKey("/other", "a".repeat(40), "src/a.ts");
  assert.ok(first && moved && otherRoot);
  assert.notEqual(first, moved, "a commit or checkout must miss");
  assert.notEqual(first, otherRoot);
  // An unborn HEAD has no id to pin a text to.
  assert.equal(headBaselineKey("/repo", "", "src/a.ts"), null);
  assert.ok(baselineBytes(1000) >= 2000);
});
