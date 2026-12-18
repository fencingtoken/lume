import { test } from "node:test";
import assert from "node:assert/strict";
import * as xlsx from "xlsx";
import type { WorkSheet } from "xlsx";
import { buildSheet, MAX_RENDER_ROWS, PARSE_ROW_LIMIT } from "./useWorkbook";

const sheetOf = (value: Record<string, unknown>): WorkSheet => value as unknown as WorkSheet;

function readTruncated(bytes: ArrayBuffer) {
  return xlsx.read(new Uint8Array(bytes), {
    type: "array",
    cellFormula: true,
    sheetStubs: true,
    cellStyles: true,
    cellNF: true,
    cellText: true,
    cellDates: true,
    sheetRows: PARSE_ROW_LIMIT,
  });
}

test("a normal sheet keeps its trimmed range and content", () => {
  const sheet = sheetOf({
    "!ref": "A1:B3",
    A1: { t: "s", v: "name" },
    B1: { t: "s", v: "value" },
    A2: { t: "s", v: "alpha" },
    B2: { t: "n", v: 12 },
    A3: { t: "s", v: "omega" },
  });
  const model = buildSheet("Data", 0, sheet, xlsx);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 3);
  assert.equal(model.cols, 2);
  assert.equal(model.renderedRows, 3);
  assert.equal(model.renderedCols, 2);
  assert.equal(model.startRow, 0);
  assert.equal(model.startCol, 0);
  assert.equal(model.truncatedRows, false);
  assert.equal(model.truncatedCols, false);
  assert.equal(model.parseLimited, false);
  assert.equal(model.cells[0][0].text, "name");
  assert.equal(model.cells[1][1].text, "12");
});

test("blank leading rows are trimmed from the parsed range", () => {
  const sheet = sheetOf({
    "!ref": "A1:A150",
    A100: { t: "s", v: "x" },
    A150: { t: "s", v: "y" },
  });
  const model = buildSheet("Lead", 0, sheet, xlsx);
  assert.equal(model.startRow, 99);
  assert.equal(model.rows, 51);
  assert.equal(model.renderedRows, 51);
  assert.equal(model.cells[0][0].text, "x");
});

test("a sheet truncated by the parse cap reports its full row count", () => {
  const sheet = sheetOf({
    "!ref": "A1:A2000",
    "!fullref": "A1:A3000",
    A1: { t: "s", v: "first" },
    A2000: { t: "s", v: "last parsed" },
  });
  const model = buildSheet("Long", 0, sheet, xlsx);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 3000);
  assert.equal(model.cols, 1);
  assert.equal(model.startRow, 0);
  assert.equal(model.truncatedRows, true);
  assert.equal(model.parseLimited, true);
  assert.equal(model.renderedRows, MAX_RENDER_ROWS);
  assert.equal(model.cells.length, MAX_RENDER_ROWS);
  assert.equal(model.cells[0][0].text, "first");
  assert.equal(model.cells[MAX_RENDER_ROWS - 1][0].text, "");
});

test("a sheet whose data starts after the cap is not mistaken for empty", () => {
  const sheet = sheetOf({ "!ref": "A1", "!fullref": "A2001:B2500" });
  const model = buildSheet("Late", 0, sheet, xlsx);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 500);
  assert.equal(model.cols, 2);
  assert.equal(model.startRow, 2000);
  assert.equal(model.startCol, 0);
  assert.equal(model.renderedRows, 0);
  assert.equal(model.renderedCols, 0);
  assert.deepEqual(model.cells, []);
  assert.equal(model.truncatedRows, true);
  assert.equal(model.truncatedCols, true);
  assert.equal(model.parseLimited, true);
});

test("a late sheet keeps its declared start column and row span", () => {
  const sheet = sheetOf({ "!ref": "A1", "!fullref": "B2501:B2505" });
  const model = buildSheet("Late", 0, sheet, xlsx);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 5);
  assert.equal(model.cols, 1);
  assert.equal(model.startRow, 2500);
  assert.equal(model.startCol, 1);
  assert.equal(model.renderedRows, 0);
  assert.equal(model.parseLimited, true);
});

test("parsed content plus rows past the cap reports the full extent without phantom rows", () => {
  const sheet = sheetOf({
    "!ref": "A1",
    "!fullref": "A1:B2500",
    A1: { t: "s", v: "start" },
  });
  const model = buildSheet("Mixed", 0, sheet, xlsx);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 2500);
  assert.equal(model.cols, 2);
  assert.equal(model.startRow, 0);
  assert.equal(model.startCol, 0);
  assert.equal(model.renderedRows, 1);
  assert.equal(model.renderedCols, 1);
  assert.equal(model.cells.length, 1);
  assert.equal(model.cells[0][0].text, "start");
  assert.equal(model.truncatedRows, true);
  assert.equal(model.truncatedCols, true);
  assert.equal(model.parseLimited, true);
});

test("an empty sheet stays empty", () => {
  const model = buildSheet("Empty", 0, sheetOf({}), xlsx);
  assert.equal(model.isEmpty, true);
  assert.equal(model.rows, 0);
  assert.equal(model.parseLimited, false);
});

test("SheetJS sheetRows=2000 leaves the true range in !fullref", () => {
  const workbook = xlsx.utils.book_new();
  const ws = xlsx.utils.aoa_to_sheet(Array.from({ length: 3000 }, (_, i) => ["row " + (i + 1)]));
  xlsx.utils.book_append_sheet(workbook, ws, "Long");
  const bytes = xlsx.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const parsed = readTruncated(bytes);
  const model = buildSheet("Long", 0, parsed.Sheets["Long"], xlsx);
  assert.equal(PARSE_ROW_LIMIT, 2000);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 3000);
  assert.equal(model.cols, 1);
  assert.equal(model.parseLimited, true);
  assert.equal(model.renderedRows, MAX_RENDER_ROWS);
  assert.equal(model.cells[0][0].text, "row 1");
  assert.equal(model.truncatedRows, true);
});

test("a workbook declared to start at row 2001 is not empty after sheetRows", () => {
  const ws: WorkSheet = {};
  for (let row = 2000; row < 2500; row += 1) {
    ws["A" + (row + 1)] = { t: "s", v: "a" + (row + 1) };
    ws["B" + (row + 1)] = { t: "s", v: "b" + (row + 1) };
  }
  ws["!ref"] = "A2001:B2500";
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, ws, "Late");
  const bytes = xlsx.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const parsed = readTruncated(bytes);
  const model = buildSheet("Late", 0, parsed.Sheets["Late"], xlsx);
  assert.equal(model.isEmpty, false);
  assert.equal(model.rows, 500);
  assert.equal(model.cols, 2);
  assert.equal(model.startRow, 2000);
  assert.equal(model.renderedRows, 0);
  assert.equal(model.parseLimited, true);
});
