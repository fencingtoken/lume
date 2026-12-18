import { test } from "node:test";
import assert from "node:assert/strict";
import type { Tab } from "@/types";
import type { AppState } from "@/store/appState";
import { createEditorSlice } from "@/store/slices/editor";
import { applySaveResult, savedTextIsCurrent } from "./useFileSave";

const TAB_ID = "file:/ws/a.ts";

function fileTab(extra: Partial<Tab> = {}): Tab {
  return {
    id: TAB_ID,
    workspaceId: "/ws",
    target: { kind: "file", path: "/ws/a.ts", relPath: "a.ts" },
    title: "a.ts",
    subtitle: "",
    preview: false,
    revealToken: 0,
    ...extra,
  } as Tab;
}

function storeWith(tab: Tab) {
  let state = { tabs: [tab], drafts: {} } as unknown as AppState;
  const set = (partial: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
    state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
  };
  const get = () => state;
  const slice = createEditorSlice(set as never, get as never, undefined as never);
  state = { ...state, ...slice };
  return { get };
}

// The store actions schedule a debounced persist through window timers; the
// unit harness has no window and no bound app store, so record inert timers.
function withNoopTimers(run: () => void) {
  const holder = globalThis as { window?: unknown };
  const previous = holder.window;
  holder.window = { setTimeout: () => 1, clearTimeout: () => {} };
  try {
    run();
  } finally {
    holder.window = previous;
  }
}

test("a save whose editor text is unchanged leaves the tab clean", () => {
  assert.equal(savedTextIsCurrent("a\nb\n", "a\nb\n", "a\nb\n"), true);
  assert.equal(savedTextIsCurrent("a\nb\n", "a\nb\n", undefined), true);
});

test("typing while the write is in flight keeps the tab dirty", () => {
  assert.equal(savedTextIsCurrent("saved", "saved + more", "saved + more"), false);
  // Even if the debounced draft has not caught up yet, the live editor wins.
  assert.equal(savedTextIsCurrent("saved", "saved + more", "saved"), false);
});

test("after unmount, a newer draft is treated as unsaved typing", () => {
  // Tab switched mid-save: the editor is gone (currentText is null) and the
  // pending text was flushed into the draft on unmount.
  assert.equal(savedTextIsCurrent("saved", null, "saved"), true);
  assert.equal(savedTextIsCurrent("saved", null, "saved + more"), false);
  assert.equal(savedTextIsCurrent("saved", null, undefined), true);
});

test("draft comparisons ignore the file's original line endings", () => {
  // Drafts hold CodeMirror's LF text while a CRLF file is written with CRLF.
  assert.equal(savedTextIsCurrent("a\r\nb\r\n", null, "a\nb\n"), true);
  assert.equal(savedTextIsCurrent("a\r\nb\r\n", null, "a\nb\nmore"), false);
  // The live editor already returns the serialized text, compared exactly.
  assert.equal(savedTextIsCurrent("a\r\nb\r\n", "a\r\nb\r\n", "a\nb\n"), true);
});

test("applySaveResult clears dirty and the draft when the editor matches the write", () => {
  withNoopTimers(() => {
    const store = storeWith(fileTab({ dirty: true, savedMtime: 100 }));
    store.get().setTabDraft(TAB_ID, "saved");
    applySaveResult(store.get(), TAB_ID, 200, "saved", "saved", "saved");
    const state = store.get();
    assert.equal(state.tabs[0].dirty, false);
    assert.equal(state.tabs[0].savedMtime, 200);
    assert.equal(state.drafts[TAB_ID], undefined);
  });
});

test("applySaveResult keeps newer edits dirty with their draft and advances the baseline", () => {
  withNoopTimers(() => {
    const store = storeWith(fileTab({ dirty: true, savedMtime: 100, externalChange: true }));
    store.get().setTabDraft(TAB_ID, "newer");
    applySaveResult(store.get(), TAB_ID, 200, "saved", "newer", "newer");
    const state = store.get();
    assert.equal(state.tabs[0].dirty, true);
    assert.equal(state.tabs[0].savedMtime, 200);
    assert.equal(state.tabs[0].externalChange, false);
    assert.equal(state.drafts[TAB_ID], "newer");
  });
});

test("applySaveResult protects typing flushed to the draft after the editor unmounted", () => {
  withNoopTimers(() => {
    const store = storeWith(fileTab({ dirty: true, savedMtime: 100 }));
    store.get().setTabDraft(TAB_ID, "typed during save");
    applySaveResult(store.get(), TAB_ID, 200, "saved", null, "typed during save");
    const state = store.get();
    assert.equal(state.tabs[0].dirty, true);
    assert.equal(state.tabs[0].savedMtime, 200);
    assert.equal(state.drafts[TAB_ID], "typed during save");
  });
});
