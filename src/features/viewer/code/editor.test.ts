import { test } from "node:test";
import assert from "node:assert/strict";
import { codeTheme } from "./editor";

test("codeTheme returns one shared extension per mode", () => {
  assert.equal(codeTheme(true), codeTheme(true));
  assert.equal(codeTheme(false), codeTheme(false));
  assert.notEqual(codeTheme(true), codeTheme(false));
});
