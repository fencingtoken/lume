import { test } from "node:test";
import assert from "node:assert/strict";
import { lineForTop, monotonic, topForLine, withBounds } from "./scrollSync";
import { headingAtLine, headingLinesFromHtml, lineOfHeading } from "./headingLines";
import { normalizeMode } from "./modes";

test("anchors stay monotonic in line and offset", () => {
  const anchors = monotonic([
    { line: 1, top: 0 },
    { line: 3, top: 80 },
    { line: 3, top: 100 },
    { line: 5, top: 60 },
    { line: 7, top: 200 },
  ]);
  assert.deepEqual(anchors.map((a) => a.line), [1, 3, 7]);
});

test("lines and offsets interpolate both ways, bounded by the document", () => {
  const anchors = withBounds([{ line: 5, top: 100 }, { line: 9, top: 300 }], 20, 1000);
  assert.equal(topForLine(anchors, 1), 0);
  assert.equal(topForLine(anchors, 7), 200);
  assert.equal(lineForTop(anchors, 200), 7);
  assert.equal(topForLine(anchors, 21), 1000);
  for (const line of [2, 5.5, 8, 15]) {
    assert.ok(Math.abs(lineForTop(anchors, topForLine(anchors, line)) - line) < 1e-9);
  }
});

test("heading lines come from the rendered heading tags", () => {
  const html =
    '<h1 id="a" class="md-h md-h1" data-heading="a" data-source-line="1">A</h1><p data-source-line="3">x</p>' +
    '<h2 id="b&amp;c" class="md-h md-h2" data-heading="b&amp;c" data-source-line="7">B</h2>';
  const lines = headingLinesFromHtml(html, [
    { id: "a", text: "A", level: 1 },
    { id: "b&c", text: "B", level: 2 },
  ]);
  assert.deepEqual(lines, [{ id: "a", line: 1 }, { id: "b&c", line: 7 }]);
  assert.equal(headingAtLine(lines, 6), "a");
  assert.equal(headingAtLine(lines, 9), "b&c");
  assert.equal(lineOfHeading(lines, "b&c"), 7);
});

test("the document start maps to the top of the preview, above its padding", () => {
  const anchors = withBounds([{ line: 1, top: 38 }, { line: 3, top: 120 }], 10, 600);
  assert.equal(topForLine(anchors, 1), 0);
  assert.equal(lineForTop(anchors, 0), 1);
});

test("legacy and configured modes normalize", () => {
  assert.equal(normalizeMode("source"), "edit");
  assert.equal(normalizeMode("preview"), "rendered");
  assert.equal(normalizeMode("split"), "split");
  assert.equal(normalizeMode(undefined), null);
});
