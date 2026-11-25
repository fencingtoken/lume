import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FileTooLargeError,
  RangeFetchError,
  collectRange,
  fetchSlice,
  parseContentRange,
  readRange,
  readWholeFile,
  servedByFileProtocol,
} from "./rangeFetch";

/** An in-memory lume:// stand-in that caps every slice at `cap` bytes. */
function server(file: Uint8Array, cap: number, log: string[] = []): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const header = new Headers(init?.headers).get("Range");
    log.push(header ?? "none");
    if (!header) return new Response(file.slice(), { status: 200 });
    const match = /^bytes=(\d+)-(\d+)$/.exec(header)!;
    const start = Number(match[1]);
    if (start >= file.length) {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + file.length } });
    }
    const end = Math.min(Number(match[2]), file.length - 1, start + cap - 1);
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": "bytes " + start + "-" + end + "/" + file.length },
    });
  }) as typeof fetch;
}

const FILE = Uint8Array.from({ length: 35 }, (_, index) => index);

test("only the binary types lume:// serves skip base64 IPC", () => {
  for (const path of ["/a/b.pdf", "/a/Deck.PPTX", "C:\\docs\\sheet.xlsx", "/m/song.opus", "/m/clip.mkv"]) {
    assert.equal(servedByFileProtocol(path), true, path);
  }
  for (const path of ["/a/archive.zip", "/a/clip.avi", "/a/.pdf", "/a/pdf", "/a.pdf/readme"]) {
    assert.equal(servedByFileProtocol(path), false, path);
  }
});

test("Content-Range headers parse strictly", () => {
  assert.deepEqual(parseContentRange("bytes 0-65535/1234567"), { start: 0, end: 65535, total: 1234567 });
  assert.deepEqual(parseContentRange("bytes 5-9/*"), { start: 5, end: 9, total: null });
  for (const value of [null, "", "bytes */100", "bytes 9-5/100", "bytes 0-100/100", "items 0-1/2", "bytes -1-2/3"]) {
    assert.equal(parseContentRange(value), null, String(value));
  }
});

test("slices report the bytes actually sent", async () => {
  const slice = await fetchSlice("lume://x", 4, 100, { fetch: server(FILE, 10) });
  assert.equal(slice.start, 4);
  assert.equal(slice.end, 13);
  assert.equal(slice.total, 35);
  assert.deepEqual(slice.bytes, FILE.slice(4, 14));
  const ignored = await fetchSlice("lume://x", 2, 4, { fetch: (async () => new Response(FILE.slice())) as typeof fetch });
  assert.deepEqual(ignored.bytes, FILE.slice(2, 5));
  await assert.rejects(fetchSlice("lume://x", 40, 50, { fetch: server(FILE, 10) }), (error: unknown) => {
    return error instanceof RangeFetchError && error.status === 416;
  });
});

test("ranges are assembled across capped slices and stop at the end of the file", async () => {
  const log: string[] = [];
  assert.deepEqual(await readRange("lume://x", 3, 30, { fetch: server(FILE, 10, log) }), FILE.slice(3, 30));
  assert.deepEqual(log, ["bytes=3-29", "bytes=13-29", "bytes=23-29"]);
  assert.deepEqual(await readRange("lume://x", 30, 99, { fetch: server(FILE, 10) }), FILE.slice(30));
  assert.equal((await readRange("lume://x", 7, 7, { fetch: server(FILE, 10) })).byteLength, 0);
});

test("a slice that covers the window is returned without a copy", async () => {
  const bytes = new Uint8Array(8);
  const result = await collectRange(async (start) => ({ start, end: start + 7, total: 8, bytes }), 0, 8);
  assert.equal(result, bytes);
});

test("whole files are read in slices and refused above the limit", async () => {
  const log: string[] = [];
  assert.deepEqual(await readWholeFile("lume://x", 64, { fetch: server(FILE, 16, log) }), FILE);
  assert.equal(log.length, 3);
  assert.ok(log.every((header) => header !== "none"), "every request carries a Range header");
  const tooLarge: string[] = [];
  await assert.rejects(readWholeFile("lume://x", 20, { fetch: server(FILE, 16, tooLarge) }), FileTooLargeError);
  assert.equal(tooLarge.length, 1);
  const small: string[] = [];
  assert.deepEqual(await readWholeFile("lume://x", 64, { fetch: server(FILE, 64, small) }), FILE);
  assert.equal(small.length, 1);
});
