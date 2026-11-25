import { test } from "node:test";
import assert from "node:assert/strict";
import { createRangeTransport } from "./rangeTransport";
import { PDF_WHOLE_READ_MAX, openPdf } from "./pdfSource";
import { fetchSlice } from "../shared/rangeFetch";

/** A one-page PDF whose objects sit behind a large unused stream. */
function samplePdf(text: string, padding: number): Uint8Array {
  const objects: [number, string][] = [
    [6, "<< /Length " + padding + " >>\nstream\n" + "x".repeat(padding) + "\nendstream"],
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
    [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>"],
    [4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
  ];
  const content = "BT /F1 18 Tf 20 60 Td (" + text + ") Tj ET";
  objects.push([5, "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream"]);
  let body = "%PDF-1.4\n";
  const offsets = new Map<number, number>();
  for (const [id, value] of objects) {
    offsets.set(id, body.length);
    body += id + " 0 obj\n" + value + "\nendobj\n";
  }
  const xref = body.length;
  body += "xref\n0 7\n0000000000 65535 f \n";
  for (let id = 1; id <= 6; id += 1) body += String(offsets.get(id)).padStart(10, "0") + " 00000 n \n";
  body += "trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return new TextEncoder().encode(body);
}

function server(file: Uint8Array, cap: number, log: string[]): typeof fetch {
  return (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const header = new Headers(init?.headers).get("Range");
    log.push(header ?? "none");
    const match = /^bytes=(\d+)-(\d+)$/.exec(header ?? "");
    if (!match) return new Response(file.slice(), { status: 200 });
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), file.length - 1, start + cap - 1);
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": "bytes " + start + "-" + end + "/" + file.length },
    });
  }) as typeof fetch;
}

async function loadPdfjs() {
  // Rendering globals pdf.js would polyfill from node-canvas; text needs neither.
  const scope = globalThis as { DOMMatrix?: unknown; Path2D?: unknown };
  scope.DOMMatrix ??= class {};
  scope.Path2D ??= class {};
  const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.js")).default;
  // Runs the worker code in-process (pdf.js "fake worker"); it has no typings.
  const workerModule: string = "pdfjs-dist/legacy/build/pdf.worker.js";
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = (await import(workerModule)).default;
  return pdfjs;
}

async function firstPageText(task: { promise: Promise<import("pdfjs-dist").PDFDocumentProxy> }): Promise<string> {
  const doc = await task.promise;
  const content = await (await doc.getPage(1)).getTextContent();
  await doc.destroy();
  return content.items.map((item) => ("str" in item ? item.str : "")).join("");
}

test("small documents are read whole with ranged requests", async () => {
  const pdfjs = await loadPdfjs();
  const file = samplePdf("Small and whole", 200_000);
  const log: string[] = [];
  const opened = await openPdf(pdfjs, { kind: "url", url: "lume://s.pdf", attempt: 0 }, {
    onRangeFailure: () => assert.fail("no range transport for small files"),
    fetch: server(file, 8 * 1024 * 1024, log),
  });
  assert.equal(opened.byteLength, file.length);
  assert.match(await firstPageText(opened.task), /Small and whole/);
  assert.deepEqual(log, ["bytes=0-65535", "bytes=65536-" + (file.length - 1)]);
});

test("large documents stream through the range transport", async () => {
  const pdfjs = await loadPdfjs();
  const file = samplePdf("Large and lazy", PDF_WHOLE_READ_MAX + 500_000);
  const log: string[] = [];
  const opened = await openPdf(pdfjs, { kind: "url", url: "lume://l.pdf", attempt: 0 }, {
    onRangeFailure: (error) => assert.fail(String(error)),
    fetch: server(file, 8 * 1024 * 1024, log),
  });
  assert.match(await firstPageText(opened.task), /Large and lazy/);
  assert.ok(!log.includes("none"));
  assert.ok(log.length < 12, "only a few chunks were requested: " + log.join(", "));
});

test("pdf.js loads a document through capped ranged requests only", async () => {
  const pdfjs = await loadPdfjs();
  const file = samplePdf("Lume range transport", 24_000);
  const log: string[] = [];
  const fetchImpl = server(file, 700, log);
  const first = await fetchSlice("lume://doc.pdf", 0, 1023, { fetch: fetchImpl });
  assert.equal(first.total, file.length);
  const failures: unknown[] = [];
  const range = createRangeTransport(pdfjs.PDFDataRangeTransport, {
    url: "lume://doc.pdf",
    length: first.total,
    initialData: first.bytes,
    onFailure: (error) => failures.push(error),
    fetch: fetchImpl,
  });
  const task = pdfjs.getDocument({ range, disableAutoFetch: true, rangeChunkSize: 1024, isEvalSupported: false, verbosity: 0 });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const content = await page.getTextContent();
  const text = content.items.map((item) => ("str" in item ? item.str : "")).join("");
  await doc.destroy();

  assert.equal(doc.numPages, 1);
  assert.match(text, /Lume range transport/);
  assert.deepEqual(failures, []);
  assert.ok(!log.includes("none"), "no request without a Range header");
  assert.ok(log.length > 2, "pdf.js asked for ranges beyond the first chunk");
  const read = log.slice(1).reduce((sum, header) => {
    const [start, end] = header.slice(6).split("-").map(Number);
    return sum + Math.min(end, file.length - 1, start + 699) - start + 1;
  }, 0);
  assert.ok(read < file.length - 20_000, "the unused padding stream was never read (" + read + " bytes)");
});

test("a short or failed range read reports a failure instead of hanging", async () => {
  class FakeBase {
    length: number;
    initialData: Uint8Array;
    delivered: [number, number][] = [];
    constructor(length: number, initialData: Uint8Array) {
      this.length = length;
      this.initialData = initialData;
    }
    onDataRange(begin: number, chunk: Uint8Array): void {
      this.delivered.push([begin, chunk.byteLength]);
    }
    requestDataRange(_begin: number, _end: number): void {}
    abort(): void {}
  }
  const file = new Uint8Array(100);
  const failures: unknown[] = [];
  const range = createRangeTransport(FakeBase as never, {
    url: "lume://x",
    length: 200,
    initialData: file.subarray(0, 10),
    onFailure: (error) => failures.push(error),
    fetch: server(file, 64, []),
  }) as unknown as FakeBase;
  range.requestDataRange(0, 80);
  range.requestDataRange(64, 160);
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The file is no longer the 200 bytes pdf.js opened: neither range is used.
  assert.deepEqual(range.delivered, []);
  assert.equal(failures.length, 2);

  // A file that grew is just as foreign to the opened cross-reference table.
  const grownFailures: unknown[] = [];
  const grown = createRangeTransport(FakeBase as never, {
    url: "lume://x",
    length: 60,
    initialData: file.subarray(0, 10),
    onFailure: (error) => grownFailures.push(error),
    fetch: server(file, 64, []),
  }) as unknown as FakeBase;
  grown.requestDataRange(0, 40);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(grown.delivered, []);
  assert.equal(grownFailures.length, 1);
});
