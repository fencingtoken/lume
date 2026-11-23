import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";

export type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy };

export type PdfJsModule = typeof import("pdfjs-dist/legacy/build/pdf");

let modulePromise: Promise<PdfJsModule> | null = null;

/**
 * Lazily loads the pdf.js legacy build and points it at the worker bundle that
 * Vite emits for us. The promise is cached so opening another PDF in the same
 * session does not re-download the library, and a failed load can be retried.
 */
export function loadPdfjs(): Promise<PdfJsModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      const [pdfjs, worker] = await Promise.all([
        import("pdfjs-dist/legacy/build/pdf"),
        import("pdfjs-dist/legacy/build/pdf.worker.min.js?url"),
      ]);
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      return pdfjs;
    })().catch((error: unknown) => {
      modulePromise = null;
      throw error;
    });
  }
  return modulePromise;
}
