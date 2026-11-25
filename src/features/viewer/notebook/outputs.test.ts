import { test } from "node:test";
import assert from "node:assert/strict";
import { latexBody, svgDataUrl } from "./outputs";

test("one wrapping pair of math delimiters is removed from LaTeX outputs", () => {
  assert.equal(latexBody("$\\displaystyle x^{2}$"), "\\displaystyle x^{2}");
  assert.equal(latexBody(" $$\\frac{1}{2}$$\n"), "\\frac{1}{2}");
  assert.equal(latexBody("\\[ a + b \\]"), "a + b");
  assert.equal(latexBody("\\(a\\)"), "a");
  assert.equal(latexBody("\\begin{equation}x\\end{equation}"), "\\begin{equation}x\\end{equation}");
  // Two separate formulas are not one wrapped formula.
  assert.equal(latexBody("$a$ and $b$"), "$a$ and $b$");
});

test("SVG outputs become self-contained image URLs", () => {
  const plain = svgDataUrl('<svg width="10" height="10"><path d="M0 0"/></svg>');
  assert.ok(plain.startsWith("data:image/svg+xml;charset=utf-8,"));
  assert.ok(decodeURIComponent(plain.slice(plain.indexOf(",") + 1)).startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="10"'));
  const named = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"></svg>';
  assert.equal(decodeURIComponent(svgDataUrl(named).split(",").slice(1).join(",")), named);
  const onlyXlink = '<svg xmlns:xlink="http://www.w3.org/1999/xlink"></svg>';
  assert.ok(decodeURIComponent(svgDataUrl(onlyXlink)).includes('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink'));
  assert.equal(svgDataUrl("<svg>\ud800</svg>"), "");
});
