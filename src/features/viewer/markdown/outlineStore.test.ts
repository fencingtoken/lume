import { test } from "node:test";
import assert from "node:assert/strict";
import {
  consumePendingAnchor,
  resetOutline,
  setPendingAnchor,
  subscribePendingAnchor,
  useOutlineStore,
} from "./outlineStore";

test("resetting the Markdown outline keeps the code symbols of other tabs", () => {
  const store = useOutlineStore.getState();
  store.setCodeSymbols("tab-code", []);
  store.setOutline([{ id: "intro", text: "Intro", level: 1 }]);
  store.setActiveId("intro");
  resetOutline();
  const state = useOutlineStore.getState();
  assert.deepEqual(state.headings, []);
  assert.equal(state.activeId, null);
  assert.ok("tab-code" in state.codeSymbols);
  store.reset();
});

test("a pending anchor is only taken by the document it targets", () => {
  setPendingAnchor("usage", "/repo/b.md");
  assert.equal(consumePendingAnchor("/repo/a.md"), null);
  assert.equal(consumePendingAnchor("/repo/b.md"), "usage");
  assert.equal(consumePendingAnchor("/repo/b.md"), null);
  // Unscoped anchors keep the old behaviour: the next viewer takes them.
  setPendingAnchor("intro");
  assert.equal(consumePendingAnchor("/repo/a.md"), "intro");
});

test("mounted viewers hear about new pending anchors until they unsubscribe", () => {
  const heard: (string | null)[] = [];
  const unsubscribe = subscribePendingAnchor((path) => heard.push(path));
  setPendingAnchor("usage", "/repo/b.md");
  unsubscribe();
  setPendingAnchor("other", "/repo/c.md");
  assert.deepEqual(heard, ["/repo/b.md"]);
  setPendingAnchor(null);
  assert.equal(consumePendingAnchor(), null);
});
