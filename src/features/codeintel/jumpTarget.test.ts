import { test } from "node:test";
import assert from "node:assert/strict";
import {
  codePointColumnToOffset,
  lineTextAt,
  locationDetail,
  offsetToCodePointColumn,
  resolveColumnOffset,
  wordAtOffset,
  wordOffsets,
} from "./jumpTarget";

test("code point columns map to UTF-16 offsets", () => {
  assert.equal(codePointColumnToOffset("func Foo()", 6), 5);
  // The emoji is one code point but two UTF-16 units: Bar sits at code point
  // column 11 and UTF-16 offset 11 (0-based).
  const line = 's := "😀"; Bar()';
  assert.equal(codePointColumnToOffset(line, 11), line.indexOf("Bar"));
  assert.equal(offsetToCodePointColumn(line, line.indexOf("Bar")), 11);
  assert.equal(codePointColumnToOffset("ab", 99), 2);
  assert.equal(codePointColumnToOffset("ab", 0), 0);
});

test("offsets map back to code point columns", () => {
  assert.equal(offsetToCodePointColumn("func Foo()", 5), 6);
  assert.equal(offsetToCodePointColumn("😀x", 2), 2);
  assert.equal(offsetToCodePointColumn("abc", 99), 4);
});

test("whole-word checks respect identifier boundaries", () => {
  assert.equal(wordAtOffset("type Client struct", 5, "Client"), true);
  assert.equal(wordAtOffset("type Clients struct", 5, "Client"), false);
  assert.equal(wordAtOffset("x.Client", 2, "Client"), true);
  assert.deepEqual(wordOffsets("a, ab, a", "a"), [0, 7]);
});

test("resolveColumnOffset prefers the identifier at the reported column", () => {
  assert.equal(resolveColumnOffset("func (c *Client) Do() {}", 18, "Do"), 17);
  // A UTF-16 based column still lands on the identifier.
  const line = '/* 😀 */ var Name = 1';
  const utf16 = line.indexOf("Name");
  assert.equal(resolveColumnOffset(line, utf16 + 1, "Name"), utf16);
  // A stale column falls back to the closest occurrence of the name.
  assert.equal(resolveColumnOffset("x := Foo + Foo", 3, "Foo"), 5);
  // Without a column the first occurrence is used; without either, null.
  assert.equal(resolveColumnOffset("  return Foo", undefined, "Foo"), 9);
  assert.equal(resolveColumnOffset("  return", undefined, "Foo"), null);
  assert.equal(resolveColumnOffset("  return", 3), 2);
});

test("lineTextAt returns one line without its line break", () => {
  const text = "package a\r\n\nfunc Foo() {}\nvar x = 1";
  assert.equal(lineTextAt(text, 1), "package a");
  assert.equal(lineTextAt(text, 2), "");
  assert.equal(lineTextAt(text, 3), "func Foo() {}");
  assert.equal(lineTextAt(text, 4), "var x = 1");
  assert.equal(lineTextAt(text, 9), "");
});

test("locationDetail is relative to the containing root", () => {
  assert.equal(locationDetail("/w/app/internal/a.go", 12, ["/w/app"]), "internal/a.go:12");
  assert.equal(locationDetail("/w/app/x.go", 1, ["/w", "/w/app/"]), "x.go:1");
  assert.equal(locationDetail("/opt/lib/site-packages/requests/api.py", 3, ["/w"]), "requests/api.py:3");
});
