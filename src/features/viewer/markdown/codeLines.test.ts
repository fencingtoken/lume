import { test } from "node:test";
import assert from "node:assert/strict";
import { splitHighlightedLines } from "./codeLines";

const text = (html: string) => html.replace(/<[^>]+>/g, "");

test("one line element per source line, trailing newline dropped", () => {
  const out = splitHighlightedLines("a\nb\n");
  assert.equal(out.lines, 2);
  assert.equal(out.html, '<span class="md-code__line">a\n</span><span class="md-code__line">b\n</span>');
});

test("spans crossing a newline are closed and reopened", () => {
  const out = splitHighlightedLines('x <span class="hljs-comment">/* one\ntwo */</span> y');
  assert.equal(out.lines, 2);
  assert.equal(
    out.html,
    '<span class="md-code__line">x <span class="hljs-comment">/* one</span>\n</span>' +
      '<span class="md-code__line"><span class="hljs-comment">two */</span> y\n</span>',
  );
});

test("text content is the original source", () => {
  const src = 'a &lt; b\n<span class="s">"x\n\ny"</span>\n';
  assert.equal(text(splitHighlightedLines(src).html), text(src));
});

test("empty block still yields one line", () => {
  assert.equal(splitHighlightedLines("").lines, 1);
});
