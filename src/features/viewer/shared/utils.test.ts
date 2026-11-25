import { test } from "node:test";
import assert from "node:assert/strict";
import { base64ToBytes, formatDuration, wholeArrayBuffer } from "./utils";

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, index) => index);
const ALL_BYTES_BASE64 = Buffer.from(ALL_BYTES).toString("base64");

function withFromBase64(value: unknown, run: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  Object.defineProperty(Uint8Array, "fromBase64", { value, configurable: true, writable: true });
  try {
    run();
  } finally {
    if (descriptor) Object.defineProperty(Uint8Array, "fromBase64", descriptor);
    else delete (Uint8Array as unknown as { fromBase64?: unknown }).fromBase64;
  }
}

test("base64 decoding without native support round-trips every byte value", () => {
  withFromBase64(undefined, () => {
    assert.deepEqual(base64ToBytes(ALL_BYTES_BASE64), ALL_BYTES);
    assert.deepEqual(base64ToBytes(""), new Uint8Array(0));
    assert.throws(() => base64ToBytes("not base64!"));
  });
});

test("base64 decoding prefers the native decoder and falls back when it throws", () => {
  let calls = 0;
  withFromBase64(
    (value: string) => {
      calls += 1;
      return new Uint8Array(Buffer.from(value, "base64"));
    },
    () => assert.deepEqual(base64ToBytes(ALL_BYTES_BASE64), ALL_BYTES),
  );
  assert.equal(calls, 1);
  withFromBase64(
    () => {
      throw new SyntaxError("unsupported");
    },
    () => assert.deepEqual(base64ToBytes(ALL_BYTES_BASE64), ALL_BYTES),
  );
});

test("whole views share their buffer, partial views are copied", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  assert.equal(wholeArrayBuffer(bytes), bytes.buffer);
  const part = bytes.subarray(1, 3);
  const copy = wholeArrayBuffer(part);
  assert.notEqual(copy, bytes.buffer);
  assert.deepEqual(new Uint8Array(copy), new Uint8Array([2, 3]));
});

test("durations format as minutes and seconds", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(65.4), "1:05");
  assert.equal(formatDuration(Number.NaN), "0:00");
});
