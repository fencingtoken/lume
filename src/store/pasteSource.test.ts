import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileClipboard, OsClipboard } from "@/types";
import { choosePasteSource, pastedImageName, systemPasteable } from "./pasteSource.ts";

const item = { path: "/w/a.md", relPath: "a.md", name: "a.md", kind: "file" as const, workspaceId: "w", rootPath: "/w" };
const internal = (pasteboardChange?: number | null): FileClipboard => ({ mode: "copy", items: [item], pasteboardChange });
const os = (changeCount: number | null, extra: Partial<OsClipboard> = {}): OsClipboard => ({
  changeCount,
  files: [],
  image: false,
  text: null,
  ...extra,
});
const finderFile = { path: "/Users/me/Desktop/x.txt", name: "x.txt", kind: "file" as const };

test("Lume's clipboard wins while the pasteboard is unchanged", () => {
  assert.equal(choosePasteSource(internal(7), os(7, { files: [finderFile] })), "internal");
});

test("a newer Finder copy wins over Lume's clipboard", () => {
  assert.equal(choosePasteSource(internal(7), os(8, { files: [finderFile] })), "system");
  assert.equal(choosePasteSource(internal(7), os(8, { image: true })), "system");
});

test("newer plain text does not discard Lume's clipboard", () => {
  assert.equal(choosePasteSource(internal(7), os(9, { text: "hello" })), "internal");
});

test("unknown change counts keep Lume's clipboard", () => {
  assert.equal(choosePasteSource(internal(undefined), os(9, { files: [finderFile] })), "internal");
  assert.equal(choosePasteSource(internal(null), os(9, { files: [finderFile] })), "internal");
  assert.equal(choosePasteSource(internal(3), null), "internal");
});

test("without Lume's clipboard only files or images are pasteable", () => {
  assert.equal(choosePasteSource(null, os(1, { files: [finderFile] })), "system");
  assert.equal(choosePasteSource(null, os(1, { text: "/Users/me/Desktop/x.txt" })), null);
  assert.equal(choosePasteSource(null, null), null);
  assert.equal(systemPasteable(os(1, { image: true })), true);
});

test("pasted image names carry a sortable timestamp", () => {
  assert.equal(pastedImageName("Pasted image", new Date(2026, 10, 6, 9, 5, 3)), "Pasted image 2026-11-06 09.05.03.png");
});
