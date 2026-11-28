import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TABULAR_ROW_CAP, parseTabularText, tabularFlavorForPath } from "./tableData";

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

  it("handles CRLF, quoted newlines, quoted CR and escaped quotes", () => {
    const csv = 'a,b\r\n"line1\nline2","x""y"\r\n"keep\rcr",plain\r\n4,"""q"""\r\n';
    const model = parseTabularText(csv, "csv");
    assert.deepEqual(model.headers, ["a", "b"]);
    assert.deepEqual(
      model.rows.map((row) => [row.sourceLine, ...row.cells.map((c) => c.text)]),
      [
        [2, "line1\nline2", 'x"y'],
        [4, "keep\rcr", "plain"],
        [5, "4", '"q"'],
      ],
    );
    assert.equal(model.rows[2]?.cells[0]?.numeric, true);
  });

  it("keeps a quote that does not open a field and drops a bare CR", () => {
    const model = parseTabularText('h1,h2\nab"c,d\re\n', "csv");
    assert.deepEqual(model.rows[0]?.cells.map((c) => c.text), ['ab"c', "de"]);
  });

  it("parses TSV with commas inside fields", () => {
    const model = parseTabularText("k\tv\na,b\t1\n", "tsv");
    assert.deepEqual(model.rows[0]?.cells.map((c) => c.text), ["a,b", "1"]);
  });

  it("detects numeric cells with signs, exponents, percent and padding", () => {
    const model = parseTabularText("n\n-1.5e3\n 42% \n.5\nv1\n1.2.3\n+\n", "csv");
    assert.deepEqual(model.rows.map((r) => r.cells[0]?.numeric), [true, true, true, false, false, false]);
  });

  it("caps rows but still counts every record", () => {
    const lines = ["id"];
    for (let i = 0; i < TABULAR_ROW_CAP + 25; i += 1) lines.push(String(i));
    const model = parseTabularText(lines.join("\n") + "\n", "csv");
    assert.equal(model.rows.length, TABULAR_ROW_CAP);
    assert.equal(model.totalRows, TABULAR_ROW_CAP + 25);
    assert.equal(model.capped, true);
    assert.equal(model.rows.at(-1)?.cells[0]?.text, String(TABULAR_ROW_CAP - 1));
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
