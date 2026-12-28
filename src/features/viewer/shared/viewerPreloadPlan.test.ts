import { test } from "node:test";
import assert from "node:assert/strict";
import { PRELOAD_ORDER, VIEWER_KEYS, planViewerPreload, preloadActivityKey } from "./viewerPreloadPlan";

test("the default preload plan warms every light viewer but not the Markdown stack", () => {
  const plan = planViewerPreload(new Set());
  assert.equal(plan.length, VIEWER_KEYS.length - 2);
  assert.equal(plan.includes("markdown"), false);
  assert.equal(plan.includes("notebook"), false);
  assert.equal(new Set(plan).size, plan.length);
  assert.equal(plan[0], "image");
  assert.equal(plan[plan.length - 1], "gitStory");
});

test("restored viewers move ahead of the default order, including the Markdown stack", () => {
  const plan = planViewerPreload(new Set(["markdown", "notebook", "pdf", "image"]));
  assert.deepEqual(plan.slice(0, 4), ["image", "notebook", "pdf", "markdown"]);
  assert.equal(plan.length, VIEWER_KEYS.length);
  assert.equal(new Set(plan).size, plan.length);
  assert.ok(PRELOAD_ORDER.indexOf("image") < PRELOAD_ORDER.indexOf("pdf"));
});

test("the activity key ignores unrelated state but follows tab and workspace changes", () => {
  const base = {
    hydrated: true,
    activeWorkspaceId: "/ws",
    activeTabId: "a",
    secondaryTabId: null,
    welcomeOpen: false,
    tabs: [{ id: "a", reloadToken: 0, target: { kind: "file", path: "/ws/README.md" } }],
  };
  assert.equal(preloadActivityKey(base), preloadActivityKey({ ...base }));
  assert.notEqual(preloadActivityKey(base), preloadActivityKey({ ...base, activeTabId: "b" }));
  assert.notEqual(preloadActivityKey(base), preloadActivityKey({ ...base, activeWorkspaceId: "/other" }));
  assert.notEqual(
    preloadActivityKey(base),
    preloadActivityKey({ ...base, tabs: [{ ...base.tabs[0], target: { kind: "file", path: "/ws/other.md" } }] }),
  );
});
