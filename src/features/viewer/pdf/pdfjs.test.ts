import { test } from "node:test";
import assert from "node:assert/strict";
import { PDF_DOCUMENT_OPTIONS } from "./pdfjs";

test("pdf.js never compiles font programs with eval (CVE-2024-4367)", () => {
  assert.equal(PDF_DOCUMENT_OPTIONS.isEvalSupported, false);
});
