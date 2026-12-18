import { test } from "node:test";
import assert from "node:assert/strict";
import type { Tab } from "@/types";
import type { AppState } from "@/store/appState";
import { createEditorSlice } from "./editor";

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

// The actions schedule a debounced persist through window timers; the unit
// harness has no window and no bound app store, so record inert timers.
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

test("setTabSavedMtime advances the save baseline but keeps dirty and the draft", () => {
  withNoopTimers(() => {
    const store = storeWith(fileTab({ dirty: true, savedMtime: 100, externalChange: true }));
    store.get().setTabDraft(TAB_ID, "newer text");
    store.get().setTabSavedMtime(TAB_ID, 200);
    const state = store.get();
    assert.equal(state.tabs[0].savedMtime, 200);
    assert.equal(state.tabs[0].dirty, true);
    assert.equal(state.tabs[0].externalChange, false);
    assert.equal(state.drafts[TAB_ID], "newer text");
  });
});

test("markTabSaved still clears dirty and the draft when the editor matches disk", () => {
  withNoopTimers(() => {
    const store = storeWith(fileTab({ dirty: true, savedMtime: 100 }));
    store.get().setTabDraft(TAB_ID, "saved text");
    store.get().markTabSaved(TAB_ID, 300);
    const state = store.get();
    assert.equal(state.tabs[0].savedMtime, 300);
    assert.equal(state.tabs[0].dirty, false);
    assert.equal(state.drafts[TAB_ID], undefined);
  });
});

test("setTabSavedMtime ignores missing tabs and non-finite mtimes", () => {
  withNoopTimers(() => {
    const store = storeWith(fileTab({ dirty: true, savedMtime: 100 }));
    store.get().setTabSavedMtime("missing", 200);
    store.get().setTabSavedMtime(TAB_ID, Number.NaN);
    assert.equal(store.get().tabs[0].savedMtime, 100);
    assert.equal(store.get().tabs[0].dirty, true);
  });
});
