import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { readEntryBounded, type ReadableEntry } from "./entryRead";

async function loadEntry(name: string, content: Uint8Array): Promise<ReadableEntry> {
  const writer = new JSZip();
  writer.file(name, content, { compression: "DEFLATE" });
  const bytes = await writer.generateAsync({ type: "uint8array" });
  const archive = await JSZip.loadAsync(bytes);
  const entry = archive.file(name);
  assert.ok(entry);
  return entry as unknown as ReadableEntry;
}

test("bounded reads return the whole entry under the limit", async () => {
  const content = Uint8Array.from({ length: 200_000 }, (_, index) => (index * 7) % 251);
  const entry = await loadEntry("data.bin", content);
  assert.deepEqual(await readEntryBounded(entry, 512 * 1024), content);
  assert.deepEqual(await readEntryBounded(entry, content.length), content);
});

test("bounded reads stop inflating once an entry passes the limit", async () => {
  // Incompressible data spans many 16 KB input blocks, so the stream must
  // pause after the limit instead of inflating all of it. (A zip bomb reaches
  // the limit inside one block; inflation then stops at that block's end.)
  const noise = new Uint8Array(4 * 1024 * 1024);
  for (let offset = 0; offset < noise.length; offset += 65536) {
    crypto.getRandomValues(noise.subarray(offset, offset + 65536));
  }
  const entry = await loadEntry("noise.bin", noise);
  let streamed = 0;
  const original = entry.internalStream!.bind(entry);
  entry.internalStream = (type) => {
    const stream = original(type);
    stream.on("data", (chunk) => {
      streamed += chunk.byteLength;
    });
    return stream;
  };
  assert.equal(await readEntryBounded(entry, 64 * 1024), null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(streamed < 1024 * 1024, "stopped inflating after the limit (" + streamed + " bytes)");
});

test("a zip bomb entry is refused instead of being buffered", async () => {
  const entry = await loadEntry("bomb.txt", new Uint8Array(8 * 1024 * 1024));
  assert.equal(await readEntryBounded(entry, 512 * 1024), null);
});

test("aborting a read stops it and resolves null", async () => {
  const content = new Uint8Array(1024 * 1024);
  crypto.getRandomValues(content.subarray(0, 65536));
  const entry = await loadEntry("big.bin", content);
  const controller = new AbortController();
  const pending = readEntryBounded(entry, 4 * 1024 * 1024, controller.signal);
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(await readEntryBounded(entry, 4 * 1024 * 1024, controller.signal), null);
});

test("entries without streaming fall back to a checked full read", async () => {
  const entry: ReadableEntry = { async: async () => new Uint8Array(10) };
  assert.equal((await readEntryBounded(entry, 10))?.byteLength, 10);
  assert.equal(await readEntryBounded(entry, 9), null);
});
