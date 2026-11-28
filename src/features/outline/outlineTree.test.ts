import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { activeSymbolForLine, visibleOutlineItems } from "./outlineTree";
import type { CodeSymbol } from "@/features/codeintel/symbols";

describe("outlineTree", () => {
  it("tracks active symbol by line", () => {
    const symbols: CodeSymbol[] = [
      { id: "s1", name: "Server", kind: "class", line: 5, column: 1, depth: 0 },
      { id: "s2", name: "start", kind: "method", line: 12, column: 3, depth: 1 },
      { id: "s3", name: "stop", kind: "method", line: 28, column: 3, depth: 1 },
    ];
    assert.equal(activeSymbolForLine(symbols, 1), "s1");
    assert.equal(activeSymbolForLine(symbols, 15), "s2");
    assert.equal(activeSymbolForLine(symbols, 40), "s3");
  });

  it("folds descendants of collapsed items and preserves ancestors when filtering", () => {
    const items = [
      { id: "h1", depth: 0, text: "Architecture" },
      { id: "h2", depth: 1, text: "Storage Engine" },
      { id: "h3", depth: 2, text: "WAL Format" },
      { id: "h4", depth: 0, text: "Benchmarks" },
    ];
    const folded = visibleOutlineItems(items, "", new Set(["h1"]));
    assert.deepEqual(folded.map((e) => e.item.id), ["h1", "h4"]);
    assert.equal(folded[0]?.collapsed, true);

    const filtered = visibleOutlineItems(items, "wal", new Set(["h1"]));
    assert.deepEqual(filtered.map((e) => e.item.id), ["h1", "h2", "h3"]);
  });
});
