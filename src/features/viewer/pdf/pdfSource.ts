import type { PDFDocumentLoadingTask } from "pdfjs-dist";
import { PDF_DOCUMENT_OPTIONS, type PdfJsModule } from "./pdfjs";
import { createRangeTransport } from "./rangeTransport";
import { continueRange, fetchSlice, type FetchOptions } from "../shared/rangeFetch";

/** Where a preview reads its document from. */
export type PdfSource =
  /** Bytes already in memory (the browser mock reads them through IPC). */
  | { kind: "bytes"; bytes: Uint8Array }
  /** A lume:// URL; `attempt` gives a retry a fresh identity. */
  | { kind: "url"; url: string; attempt: number };

/** pdf.js's own chunk size; the first request doubles as the length probe. */
export const PDF_CHUNK_BYTES = 64 * 1024;
/** Documents up to this size are read in one go instead of on demand. */
export const PDF_WHOLE_READ_MAX = 4 * 1024 * 1024;

export interface OpenedPdf {
  task: PDFDocumentLoadingTask;
  byteLength: number;
}

interface OpenOptions extends FetchOptions {
  /** A later range read failed; the document cannot finish loading. */
  onRangeFailure: (error: unknown) => void;
}

/**
 * Starts loading `source`. pdf.js never sends a request without a Range header
 * here: the native side would read the whole file into memory for it. Small
 * files are read whole; larger ones stream through a PDFDataRangeTransport
 * that fetches only the ranges pdf.js asks for (disableAutoFetch).
 */
export async function openPdf(pdfjs: PdfJsModule, source: PdfSource, options: OpenOptions): Promise<OpenedPdf> {
  if (source.kind === "bytes") {
    // pdf.js transfers the buffer to the worker, so it gets a private copy.
    const task = pdfjs.getDocument({ ...PDF_DOCUMENT_OPTIONS, data: new Uint8Array(source.bytes) });
    return { task, byteLength: source.bytes.byteLength };
  }
  const fetchOptions: FetchOptions = { signal: options.signal, fetch: options.fetch };
  const first = await fetchSlice(source.url, 0, PDF_CHUNK_BYTES - 1, fetchOptions);
  if (first.total <= PDF_WHOLE_READ_MAX) {
    const data = await continueRange(source.url, first, first.total, fetchOptions);
    return { task: pdfjs.getDocument({ ...PDF_DOCUMENT_OPTIONS, data }), byteLength: first.total };
  }
  const range = createRangeTransport(pdfjs.PDFDataRangeTransport, {
    url: source.url,
    length: first.total,
    initialData: first.bytes,
    onFailure: options.onRangeFailure,
    fetch: options.fetch,
  });
  const task = pdfjs.getDocument({
    ...PDF_DOCUMENT_OPTIONS,
    range,
    rangeChunkSize: PDF_CHUNK_BYTES,
    disableAutoFetch: true,
  });
  return { task, byteLength: first.total };
}
