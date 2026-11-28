import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_IGNORE_PATTERNS, DEFAULT_SESSION, DEFAULT_SETTINGS } from "./defaults";

test("default settings sit inside the ranges the store accepts", () => {
  // Mirrors sanitizeSettings in the store and the drag limits in the shell.
  assert.ok(DEFAULT_SETTINGS.codeFontSize >= 11 && DEFAULT_SETTINGS.codeFontSize <= 20);
  assert.ok(DEFAULT_SETTINGS.docFontSize >= 13 && DEFAULT_SETTINGS.docFontSize <= 22);
  assert.ok(DEFAULT_SETTINGS.sidebarWidth >= 220 && DEFAULT_SETTINGS.sidebarWidth <= 460);
  assert.ok(DEFAULT_SETTINGS.outlineWidth >= 180 && DEFAULT_SETTINGS.outlineWidth <= 360);
  assert.ok(DEFAULT_SETTINGS.terminalHeight >= 140 && DEFAULT_SETTINGS.terminalHeight <= 620);
  assert.ok(DEFAULT_SETTINGS.materialOpacity >= 0.45 && DEFAULT_SETTINGS.materialOpacity <= 1);
  assert.equal(DEFAULT_SETTINGS.ignorePatterns, DEFAULT_IGNORE_PATTERNS);
});

test("the file tree follows the active file by default (VS Code explorer.autoReveal)", () => {
  assert.equal(DEFAULT_SETTINGS.explorerAutoReveal, true);
});

test("the ignore list has no duplicates and the session starts empty", () => {
  assert.equal(new Set(DEFAULT_IGNORE_PATTERNS).size, DEFAULT_IGNORE_PATTERNS.length);
  assert.deepEqual(DEFAULT_SESSION.tabs, []);
  assert.equal(DEFAULT_SESSION.activeWorkspaceId, null);
});
