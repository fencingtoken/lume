import assert from "node:assert/strict";
import { test } from "node:test";
import { diffWrapKind, resolveDiffWrap } from "./diffWrap";

test("Markdown and plain text diffs are prose, code stays code", () => {
  assert.equal(diffWrapKind("/ws/README.md"), "prose");
  assert.equal(diffWrapKind("docs/notes.MDX"), "prose");
  assert.equal(diffWrapKind("notes.txt"), "prose");
  assert.equal(diffWrapKind("src/app/session.ts"), "code");
  assert.equal(diffWrapKind("Makefile"), "code");
});

test("prose wraps by default, code follows the global setting, a session choice wins", () => {
  assert.equal(resolveDiffWrap("prose", {}, false), true);
  assert.equal(resolveDiffWrap("code", {}, false), false);
  assert.equal(resolveDiffWrap("code", {}, true), true);
  assert.equal(resolveDiffWrap("prose", { prose: false }, false), false);
  assert.equal(resolveDiffWrap("code", { prose: false, code: true }, false), true);
});
