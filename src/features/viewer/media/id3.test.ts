import assert from "node:assert/strict";
import test from "node:test";
import { decodeTextFrame, parseId3 } from "./id3";

function syncsafe(n: number): number[] {
  return [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
}

function frame(id: string, body: number[], major: 3 | 4): number[] {
  const size = major === 4 ? syncsafe(body.length) : [0, 0, (body.length >> 8) & 0xff, body.length & 0xff];
  return [...Array.from(id, (c) => c.charCodeAt(0)), ...size, 0, 0, ...body];
}

function utf8(text: string): number[] {
  return [3, ...new TextEncoder().encode(text)];
}

function utf16(text: string): number[] {
  const out = [1, 0xff, 0xfe];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    out.push(code & 0xff, code >> 8);
  }
  return out;
}

function tag(major: 3 | 4, frames: number[][], padding = 16): Uint8Array {
  const body = [...frames.flat(), ...new Array(padding).fill(0)];
  return new Uint8Array([0x49, 0x44, 0x33, major, 0, 0, ...syncsafe(body.length), ...body]);
}

test("no ID3 header returns null", () => {
  assert.equal(parseId3(new Uint8Array([0xff, 0xfb, 0x90, 0, 0, 0, 0, 0, 0, 0, 0])), null);
});

test("v2.4 UTF-8 title, artist and album", () => {
  const bytes = tag(4, [frame("TSSE", utf8("Lavf"), 4), frame("TIT2", utf8("夜の散歩"), 4), frame("TPE1", utf8("Lume Ensemble"), 4), frame("TALB", utf8("Rooms"), 4)]);
  assert.deepEqual(parseId3(bytes), { title: "夜の散歩", artist: "Lume Ensemble", album: "Rooms" });
});

test("v2.3 UTF-16 with BOM", () => {
  const bytes = tag(3, [frame("TIT2", utf16("Night Walk"), 3), frame("TPE1", utf16("Ada"), 3)]);
  assert.deepEqual(parseId3(bytes), { title: "Night Walk", artist: "Ada" });
});

test("a tag with only encoder info yields no title", () => {
  assert.deepEqual(parseId3(tag(4, [frame("TSSE", utf8("Lavf62.12.100"), 4)])), {});
});

test("truncated buffers stop cleanly", () => {
  const bytes = tag(4, [frame("TIT2", utf8("A long enough title"), 4)]);
  assert.deepEqual(parseId3(bytes.subarray(0, 20)), {});
});

test("multi-value text frames join with a slash", () => {
  assert.equal(decodeTextFrame(new Uint8Array(utf8("Ada\u0000Grace"))), "Ada / Grace");
  assert.equal(decodeTextFrame(new Uint8Array([0, 0x43, 0x61, 0x66, 0xe9])), "Café");
});
