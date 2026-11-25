import assert from "node:assert/strict";
import test from "node:test";
import { shouldFallBackToBlob } from "./streamFallback";

test("a failed probe falls back whatever the media error", () => {
  for (const code of [0, 1, 2, 3, 4]) assert.equal(shouldFallBackToBlob(code, "failed"), true);
});

test("a network error on the stream falls back", () => {
  assert.equal(shouldFallBackToBlob(2, "ok"), true);
  assert.equal(shouldFallBackToBlob(2, "pending"), true);
});

test("decode and unsupported-format errors on a working stream do not fall back", () => {
  for (const code of [0, 1, 3, 4]) {
    assert.equal(shouldFallBackToBlob(code, "ok"), false);
    assert.equal(shouldFallBackToBlob(code, "pending"), false);
  }
});
