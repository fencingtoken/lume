import { test } from "node:test";
import assert from "node:assert/strict";
import { handlesFromListing, onlyEncryptedFiles, parseZipTimestamp, zipErrorKey, zipErrorKind } from "./nativeArchive";
import { buildArchiveTree } from "./tree";
import type { ZipEntryInfo } from "@/types";

function info(name: string, extra: Partial<ZipEntryInfo> = {}): ZipEntryInfo {
  return { name, size: 10, compressedSize: 4, isDir: name.endsWith("/"), encrypted: false, modified: null, ...extra };
}

test("DOS timestamps parse as local time", () => {
  const date = parseZipTimestamp("2024-02-29T13:05:09");
  assert.ok(date);
  assert.deepEqual(
    [date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()],
    [2024, 1, 29, 13, 5, 9],
  );
  assert.equal(parseZipTimestamp(null), null);
  assert.equal(parseZipTimestamp("1980-00-00"), null);
});

test("listings become tree handles that keep the raw stored name", () => {
  const handles = handlesFromListing({
    entries: [info("../../evil.txt", { size: 7, compressedSize: 3, modified: "2020-01-02T03:04:05" }), info("docs/")],
    totalEntries: 2,
    truncated: false,
  });
  const tree = buildArchiveTree(handles);
  const file = tree.nodesByPath.get("evil.txt");
  assert.ok(file);
  assert.equal(file.size, 7);
  assert.equal(file.compressed, 3);
  assert.equal(file.date?.getFullYear(), 2020);
  assert.equal(tree.handles.get("evil.txt")?.name, "../../evil.txt");
  assert.ok(tree.nodesByPath.get("docs")?.dir);
});

test("an archive counts as locked only when every file is encrypted", () => {
  const listing = (entries: ZipEntryInfo[]) => handlesFromListing({ entries, totalEntries: entries.length, truncated: false });
  assert.equal(onlyEncryptedFiles(listing([info("a/"), info("a/b", { encrypted: true })])), true);
  assert.equal(onlyEncryptedFiles(listing([info("a", { encrypted: true }), info("b")])), false);
  assert.equal(onlyEncryptedFiles(listing([info("a/")])), false);
});

test("native error prefixes map to reasons", () => {
  assert.equal(zipErrorKind("ENCRYPTED: This entry is password-protected"), "encrypted");
  assert.equal(zipErrorKind("UNSUPPORTED: Compression method 14"), "unsupported");
  assert.equal(zipErrorKind("NOT_FOUND: No entry named x"), "missing");
  assert.equal(zipErrorKind("TOO_LARGE: The archive index is too large"), "tooLarge");
  assert.equal(zipErrorKind("Cannot read this archive (eof)"), null);
});

test("archive-level errors use archive wording, entry errors entry wording", () => {
  assert.equal(zipErrorKey("UNSUPPORTED: unsupported Zip archive", "archive"), "office.zip.archiveUnsupported");
  assert.equal(zipErrorKey("UNSUPPORTED: Compression method 14", "entry"), "office.zip.entryUnsupported");
  assert.equal(zipErrorKey("TOO_LARGE: The archive index is too large", "archive"), "office.zip.indexTooLarge");
  assert.equal(zipErrorKey("ENCRYPTED: x", "archive"), "office.zip.encrypted");
  assert.equal(zipErrorKey("ENCRYPTED: x", "entry"), "office.zip.entryEncrypted");
  assert.equal(zipErrorKey("NOT_FOUND: No entry named x", "archive"), null);
  assert.equal(zipErrorKey("Cannot read this archive (eof)", "archive"), null);
});
