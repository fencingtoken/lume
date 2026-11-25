import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocBlocks } from "./hoverDoc";

test("unindented lines join into paragraphs split by blank lines", () => {
  assert.deepEqual(parseDocBlocks("Foo does X.\nMore text.\n\nSecond paragraph."), [
    { kind: "paragraph", text: "Foo does X. More text." },
    { kind: "paragraph", text: "Second paragraph." },
  ]);
});

test("indented spans become code blocks without their common indentation", () => {
  assert.deepEqual(parseDocBlocks("Example:\n\n\tx := Foo()\n\t\tx.Bar()\n\n\tdone()\nAfter."), [
    { kind: "paragraph", text: "Example:" },
    { kind: "code", text: "x := Foo()\n\tx.Bar()\n\ndone()" },
    { kind: "paragraph", text: "After." },
  ]);
});

test("indented spans starting with a marker become lists", () => {
  assert.deepEqual(parseDocBlocks("Options:\n  - fast\n  - safe and\n    simple\n  1. numbered"), [
    { kind: "paragraph", text: "Options:" },
    { kind: "list", items: ["fast", "safe and simple", "numbered"] },
  ]);
});

test("headings and CRLF input", () => {
  assert.deepEqual(parseDocBlocks("# Usage\r\n\r\nCall it."), [
    { kind: "heading", text: "Usage" },
    { kind: "paragraph", text: "Call it." },
  ]);
});

test("a leftover space after the comment marker is not read as code", () => {
  assert.deepEqual(parseDocBlocks(" Foo does X.\n\n \tcode()"), [
    { kind: "paragraph", text: "Foo does X." },
    { kind: "code", text: "code()" },
  ]);
  assert.deepEqual(parseDocBlocks(""), []);
});
