import { test } from "node:test";
import assert from "node:assert/strict";
import { createSvgCache, renameDiagramId } from "./mermaidCache";

const svg = (id: string) =>
  '<svg id="' + id + '"><style>#' + id + ' .node{fill:red}</style>' +
  '<marker id="' + id + '_flowchart-v2-pointEnd"/><path marker-end="url(#' + id + '_flowchart-v2-pointEnd)"/></svg>';

test("renaming a diagram id touches every reference but not longer ids", () => {
  assert.equal(renameDiagramId(svg("lume-mermaid-1"), "lume-mermaid-1", "lume-mermaid-7"), svg("lume-mermaid-7"));
  const mixed = '<g id="lume-mermaid-1"/><g id="lume-mermaid-12"/>';
  assert.equal(
    renameDiagramId(mixed, "lume-mermaid-1", "lume-mermaid-3"),
    '<g id="lume-mermaid-3"/><g id="lume-mermaid-12"/>',
  );
  assert.equal(renameDiagramId("a.b", "a.b", "a.b"), "a.b");
});

test("cached diagrams come back under the id of the node they fill", () => {
  const cache = createSvgCache(4);
  assert.equal(cache.get("theme\u0000graph TD", "lume-mermaid-2"), null);
  cache.set("theme\u0000graph TD", "lume-mermaid-1", svg("lume-mermaid-1"));
  assert.equal(cache.get("theme\u0000graph TD", "lume-mermaid-9"), svg("lume-mermaid-9"));
  assert.equal(cache.get("other-theme\u0000graph TD", "lume-mermaid-10"), null);
});

test("the cache evicts the least recently used diagram", () => {
  const cache = createSvgCache(2);
  cache.set("a", "lume-mermaid-1", svg("lume-mermaid-1"));
  cache.set("b", "lume-mermaid-2", svg("lume-mermaid-2"));
  assert.notEqual(cache.get("a", "lume-mermaid-3"), null);
  cache.set("c", "lume-mermaid-4", svg("lume-mermaid-4"));
  assert.equal(cache.get("b", "lume-mermaid-5"), null);
  assert.notEqual(cache.get("a", "lume-mermaid-6"), null);
  assert.notEqual(cache.get("c", "lume-mermaid-7"), null);
});
