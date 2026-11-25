import test from "node:test";
import assert from "node:assert/strict";
import { ACTION_ICON } from "./actionIcons";

test("every action owns a distinct icon", () => {
  const seen = new Map<unknown, string>();
  for (const [action, icon] of Object.entries(ACTION_ICON)) {
    assert.equal(seen.get(icon), undefined, action + " reuses the icon of " + seen.get(icon));
    seen.set(icon, action);
  }
});
