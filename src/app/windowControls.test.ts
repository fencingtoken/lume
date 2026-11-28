import { test } from "node:test";
import assert from "node:assert/strict";
import { maximizeAction } from "./windowControls";

test("the maximize button asks for restore while the window is maximized", () => {
  assert.equal(maximizeAction(false), "maximize");
  assert.equal(maximizeAction(true), "restore");
});
