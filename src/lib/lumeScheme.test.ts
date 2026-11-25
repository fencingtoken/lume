import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { LUME_SCHEME_TYPES, lumeSchemeMime, servedByFileProtocol } from "./lumeScheme";

/** Where the native lume:// handler has lived; the first that exists is read. */
const RUST_CANDIDATES = [
  "../../src-tauri/src/files/protocol.rs",
  "../../src-tauri/src/app/protocol.rs",
  "../../src-tauri/src/protocol.rs",
];

function rustSource(): string {
  for (const candidate of RUST_CANDIDATES) {
    const url = new URL(candidate, import.meta.url);
    if (existsSync(url)) return readFileSync(url, "utf8");
  }
  throw new Error("protocol.rs not found; update RUST_CANDIDATES in lumeScheme.test.ts");
}

/** Text between `start` and the next `end` after it. */
function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, "missing " + start + " in protocol.rs");
  const to = source.indexOf(end, from + start.length);
  assert.ok(to >= 0, "missing " + end + " after " + start + " in protocol.rs");
  return source.slice(from + start.length, to);
}

const quoted = (text: string) => [...text.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
const sorted = (values: Iterable<string>) => [...values].sort();

test("the TS table lists exactly the extensions protocol.rs allows", () => {
  const allowlist = between(rustSource(), "let allowed = matches!(", ");");
  const rust = quoted(allowlist).filter((value) => value !== "");
  assert.ok(rust.length > 0, "no extensions parsed from protocol.rs");
  assert.deepEqual(sorted(Object.keys(LUME_SCHEME_TYPES)), sorted(new Set(rust)));
});

test("MIME types spelled out in protocol.rs match the TS table", () => {
  const arms = between(rustSource(), "fn content_type(", "_ =>");
  let checked = 0;
  for (const match of arms.matchAll(/((?:"[^"]+"\s*\|?\s*)+)=>\s*"([^"]+)"/g)) {
    for (const ext of quoted(match[1])) {
      assert.equal(lumeSchemeMime(ext), match[2], ext);
      checked += 1;
    }
  }
  assert.ok(checked > 0, "no content_type arms parsed from protocol.rs");
});

test("lumeSchemeMime is case-insensitive and rejects unserved types", () => {
  assert.equal(lumeSchemeMime("PDF"), "application/pdf");
  assert.equal(lumeSchemeMime("zip"), undefined);
  assert.equal(lumeSchemeMime("constructor"), undefined);
});

test("only the binary types lume:// serves skip base64 IPC", () => {
  for (const path of ["/a/b.pdf", "/a/Deck.PPTX", "C:\\docs\\sheet.xlsx", "/m/song.opus", "/m/clip.mkv"]) {
    assert.equal(servedByFileProtocol(path), true, path);
  }
  for (const path of ["/a/archive.zip", "/a/clip.avi", "/a/.pdf", "/a/pdf", "/a.pdf/readme", "/a/logo.png", "/a/x.toString"]) {
    assert.equal(servedByFileProtocol(path), false, path);
  }
});
