import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuickQuery, symbolScore } from "./quickOpenQuery";

test("plain text is a file query", () => {
  assert.deepEqual(parseQuickQuery("  readme "), { kind: "file", query: "readme" });
});

test("file:line and file:line:col", () => {
  assert.deepEqual(parseQuickQuery("app.ts:12"), { kind: "file", query: "app.ts", line: 12 });
  assert.deepEqual(parseQuickQuery("src/app.ts:12:5"), { kind: "file", query: "src/app.ts", line: 12, column: 5 });
  assert.deepEqual(parseQuickQuery("app.ts:12:"), { kind: "file", query: "app.ts", line: 12 });
});

test("a trailing colon or a zero line keeps the file query", () => {
  assert.deepEqual(parseQuickQuery("app.ts:"), { kind: "file", query: "app.ts" });
  assert.deepEqual(parseQuickQuery("app.ts:0"), { kind: "file", query: "app.ts" });
  assert.deepEqual(parseQuickQuery("app.ts:x"), { kind: "file", query: "app.ts:x" });
});

test(":line and :line:col target the current file", () => {
  assert.deepEqual(parseQuickQuery(":42"), { kind: "line", line: 42 });
  assert.deepEqual(parseQuickQuery(":42:7"), { kind: "line", line: 42, column: 7 });
  assert.deepEqual(parseQuickQuery(":42,7"), { kind: "line", line: 42, column: 7 });
  assert.deepEqual(parseQuickQuery(":"), { kind: "line" });
  assert.deepEqual(parseQuickQuery(":abc"), { kind: "line" });
});

test("@ asks for a symbol", () => {
  assert.deepEqual(parseQuickQuery("@"), { kind: "symbol", query: "" });
  assert.deepEqual(parseQuickQuery("@ serve "), { kind: "symbol", query: "serve" });
});

test("symbol score prefers prefixes, then substrings, then subsequences", () => {
  const prefix = symbolScore("ser", "Serve") ?? -Infinity;
  const inner = symbolScore("ser", "newServer") ?? -Infinity;
  const sparse = symbolScore("sr", "Server") ?? -Infinity;
  assert.ok(prefix > inner && inner > sparse);
  assert.equal(symbolScore("zz", "Serve"), null);
  assert.equal(symbolScore("", "Serve"), 0);
});

test("# asks for a workspace symbol or heading", () => {
  assert.deepEqual(parseQuickQuery("#"), { kind: "workspaceSymbol", query: "" });
  assert.deepEqual(parseQuickQuery("# DiffSurface "), { kind: "workspaceSymbol", query: "DiffSurface" });
});
