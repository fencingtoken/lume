import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseTabularText, tabularFlavorForPath } from "./tableData";

describe("tableData", () => {
  it("detects csv, tsv, and jsonl paths", () => {
    assert.equal(tabularFlavorForPath("/a/b/metrics.csv"), "csv");
    assert.equal(tabularFlavorForPath("/a/b/data.TSV"), "tsv");
    assert.equal(tabularFlavorForPath("/a/b/eval.jsonl"), "jsonl");
    assert.equal(tabularFlavorForPath("/a/b/config.json"), null);
  });

  it("parses RFC 4180 CSV with quoted commas, escaped quotes, and source lines", () => {
    const csv = 'model,score,note\n"gpt-4",92.5,"fast, ""clean"""\nclaude,94.1,ok\n';
    const model = parseTabularText(csv, "csv");
    assert.deepEqual(model.headers, ["model", "score", "note"]);
    assert.equal(model.rows.length, 2);
    assert.equal(model.rows[0]?.sourceLine, 2);
    assert.equal(model.rows[0]?.cells[0]?.text, "gpt-4");
    assert.equal(model.rows[0]?.cells[1]?.numeric, true);
    assert.equal(model.rows[0]?.cells[2]?.text, 'fast, "clean"');
    assert.equal(model.rows[1]?.sourceLine, 3);
  });

  it("parses JSONL records and unifies schema keys", () => {
    const jsonl = '{"id":1,"status":"pass"}\n{"id":2,"status":"fail","ms":42}\n';
    const model = parseTabularText(jsonl, "jsonl");
    assert.deepEqual(model.headers, ["id", "status", "ms"]);
    assert.equal(model.rows.length, 2);
    assert.equal(model.rows[0]?.cells[2]?.text, "");
    assert.equal(model.rows[1]?.cells[2]?.text, "42");
    assert.equal(model.rows[1]?.cells[2]?.numeric, true);
  });
});
