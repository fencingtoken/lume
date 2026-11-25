import { test } from "node:test";
import assert from "node:assert/strict";
import {
  draftByteLength,
  draftKeyFor,
  flushPendingDrafts,
  normalizePersistedDrafts,
  registerDraftFlusher,
  tabDraftKey,
} from "./drafts";

test("draftByteLength counts UTF-8 bytes, not UTF-16 code units", () => {
  assert.equal(draftByteLength("abc"), 3);
  assert.equal(draftByteLength("阅读"), 6);
  assert.equal(draftByteLength("😀"), 4);
});

test("draft keys identify workspace + kind + path and skip non-file tabs", () => {
  assert.equal(draftKeyFor("ws", "file", "/a.md"), "ws\u0000file\u0000/a.md");
  assert.equal(
    tabDraftKey({ workspaceId: "ws", target: { kind: "file", path: "/a.md" } } as Parameters<typeof tabDraftKey>[0]),
    draftKeyFor("ws", "file", "/a.md"),
  );
  assert.equal(
    tabDraftKey({ workspaceId: "ws", target: { kind: "commit" } } as unknown as Parameters<typeof tabDraftKey>[0]),
    null,
  );
});

test("normalizePersistedDrafts drops malformed records and keeps the newest duplicate", () => {
  const drafts = normalizePersistedDrafts([
    null,
    "text",
    { kind: "dir", workspaceId: "ws", path: "/a", text: "x" },
    { kind: "file", workspaceId: "", path: "/a", text: "x" },
    { kind: "file", workspaceId: "ws", path: "/a", text: "" },
    { kind: "file", workspaceId: "ws", path: "/a", text: "old", updatedAt: 1 },
    { kind: "file", workspaceId: "ws", path: "/a", text: "new", updatedAt: 2, savedMtime: 7, tabId: "t1" },
    { kind: "file", workspaceId: "ws", path: "/b", text: "b", savedMtime: Number.NaN, updatedAt: "x" },
  ]);
  assert.equal(drafts.length, 2);
  const a = drafts.find((draft) => draft.path === "/a");
  assert.equal(a?.text, "new");
  assert.equal(a?.savedMtime, 7);
  assert.equal(a?.tabId, "t1");
  const b = drafts.find((draft) => draft.path === "/b");
  assert.equal(b?.tabId, "file:/b");
  assert.equal(b?.savedMtime, undefined);
  assert.equal(b?.updatedAt, 0);
  assert.deepEqual(normalizePersistedDrafts({}), []);
});

test("flushPendingDrafts runs every flusher even when one throws", () => {
  const calls: string[] = [];
  const stopA = registerDraftFlusher(() => {
    calls.push("a");
    throw new Error("broken editor");
  });
  const stopB = registerDraftFlusher(() => calls.push("b"));
  flushPendingDrafts();
  assert.deepEqual(calls, ["a", "b"]);
  stopA();
  stopB();
  flushPendingDrafts();
  assert.deepEqual(calls, ["a", "b"]);
});
