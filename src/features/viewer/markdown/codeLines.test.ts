import { test } from "node:test";
import assert from "node:assert/strict";
import { splitHighlightedLines } from "./codeLines";

const text = (html: string) => html.replace(/<[^>]+>/g, "");
const row = (n: number, body: string) =>
  '<span class="md-code__line"><span class="md-code__ln" data-n="' +
  n +
  '" aria-hidden="true"></span><span class="md-code__src">' +
  body +
  "\n</span></span>";

test("one line row per source line, trailing newline dropped", () => {
  const out = splitHighlightedLines("a\nb\n");
  assert.equal(out.lines, 2);
  assert.equal(out.html, row(1, "a") + row(2, "b"));
});

test("spans crossing a newline are closed and reopened", () => {
  const out = splitHighlightedLines('x <span class="hljs-comment">/* one\ntwo */</span> y');
  assert.equal(out.lines, 2);
  assert.equal(
    out.html,
    row(1, 'x <span class="hljs-comment">/* one</span>') + row(2, '<span class="hljs-comment">two */</span> y'),
  );
});

test("text content is the original source", () => {
  const src = 'a &lt; b\n<span class="s">"x\n\ny"</span>\n';
  assert.equal(text(splitHighlightedLines(src).html), text(src));
});

test("empty block still yields one line", () => {
  assert.equal(splitHighlightedLines("").lines, 1);
  assert.equal(splitHighlightedLines("").html, row(1, ""));
});

test("each row puts its number cell before the source cell, numbered from 1", () => {
  const source = Array.from({ length: 120 }, (_, index) => "line " + (index + 1)).join("\n");
  const out = splitHighlightedLines(source);
  assert.equal(out.lines, 120);
  const rows = out.html.split('<span class="md-code__line">').slice(1);
  assert.equal(rows.length, 120);
  for (const [index, html] of rows.entries()) {
    const n = index + 1;
    assert.ok(
      html.startsWith('<span class="md-code__ln" data-n="' + n + '" aria-hidden="true"></span><span class="md-code__src">'),
      "row " + n + " does not start with its number cell",
    );
  }
  // Multi-digit numbers (10, 100) stay whole in the attribute.
  assert.match(rows[9], /data-n="10"/);
  assert.match(rows[99], /data-n="100"/);
});

test("number cells are empty, so line numbers never reach textContent", () => {
  const out = splitHighlightedLines("first\nsecond\nthird");
  assert.equal(text(out.html), "first\nsecond\nthird\n");
  assert.doesNotMatch(out.html, /<span class="md-code__ln"[^>]*>[^<]/);
});
