import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { RECENT_SEARCH_LIMIT, clearRecentSearches, readRecentSearches, rememberSearch } from "./recentSearches";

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

test("newest first, deduplicated and trimmed", () => {
  rememberSearch("/ws", "alpha");
  rememberSearch("/ws", "beta");
  rememberSearch("/ws", "  alpha ");
  assert.deepEqual(readRecentSearches("/ws"), ["alpha", "beta"]);
});

test("capped per workspace and kept apart between workspaces", () => {
  for (let index = 0; index < RECENT_SEARCH_LIMIT + 3; index += 1) rememberSearch("/a", "q" + index);
  rememberSearch("/b", "other");
  const list = readRecentSearches("/a");
  assert.equal(list.length, RECENT_SEARCH_LIMIT);
  assert.equal(list[0], "q" + (RECENT_SEARCH_LIMIT + 2));
  assert.deepEqual(readRecentSearches("/b"), ["other"]);
});

test("blank and very long queries are not remembered", () => {
  rememberSearch("/ws", "   ");
  rememberSearch("/ws", "x".repeat(500));
  assert.deepEqual(readRecentSearches("/ws"), []);
});

test("clear drops only that workspace", () => {
  rememberSearch("/a", "one");
  rememberSearch("/b", "two");
  clearRecentSearches("/a");
  assert.deepEqual(readRecentSearches("/a"), []);
  assert.deepEqual(readRecentSearches("/b"), ["two"]);
});

test("corrupt storage reads as no history", () => {
  memory.setItem("lume.search.recent.v1", "{not json");
  assert.deepEqual(readRecentSearches("/ws"), []);
  memory.setItem("lume.search.recent.v1", JSON.stringify({ "/ws": [1, "ok", null] }));
  assert.deepEqual(readRecentSearches("/ws"), ["ok"]);
});
