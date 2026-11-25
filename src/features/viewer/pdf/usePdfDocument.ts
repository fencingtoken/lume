import { useCallback, useEffect, useRef, useState } from "react";
import { loadPdfjs, type PDFDocumentLoadingTask, type PDFDocumentProxy } from "./pdfjs";
import { openPdf, type PdfSource } from "./pdfSource";

export type PdfDocumentState =
  | { kind: "loading" }
  | { kind: "password"; incorrect: boolean }
  | {
      kind: "ready";
      doc: PDFDocumentProxy;
      numPages: number;
      baseWidth: number;
      baseHeight: number;
      /** File size in bytes, also when the document streams in ranges. */
      byteLength: number;
    }
  | { kind: "error"; message: string };

/** PasswordResponses.INCORRECT_PASSWORD from pdf.js (1 = password required). */
const INCORRECT_PASSWORD = 2;

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string" && error.trim()) return error;
  return "Unknown error";
}

function errorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
}

/**
 * Owns the pdf.js document lifecycle: lazy library load, password negotiation,
 * error reporting and teardown. A new source identity starts a fresh document.
 */
export function usePdfDocument(source: PdfSource | null) {
  const [state, setState] = useState<PdfDocumentState>({ kind: "loading" });
  const passwordResolver = useRef<((password: string) => void) | null>(null);

  useEffect(() => {
    passwordResolver.current = null;
    if (!source) {
      setState({ kind: "loading" });
      return;
    }

    let disposed = false;
    let task: PDFDocumentLoadingTask | null = null;
    let doc: PDFDocumentProxy | null = null;
    const reading = new AbortController();
    setState({ kind: "loading" });

    void (async () => {
      try {
        const pdfjs = await loadPdfjs();
        if (disposed) return;
        const opened = await openPdf(pdfjs, source, {
          signal: reading.signal,
          onRangeFailure: (error) => {
            if (!disposed) setState({ kind: "error", message: describeError(error) });
          },
        });
        const loadingTask = opened.task;
        task = loadingTask;
        if (disposed) {
          void loadingTask.destroy().catch(() => undefined);
          return;
        }

        loadingTask.onPassword = (updatePassword: (password: string | Error) => void, reason: number) => {
          if (disposed) {
            updatePassword(new Error("preview closed"));
            return;
          }
          passwordResolver.current = (password: string) => updatePassword(password);
          setState({ kind: "password", incorrect: reason === INCORRECT_PASSWORD });
        };

        const document = await loadingTask.promise;
        if (disposed) {
          void document.destroy().catch(() => undefined);
          return;
        }
        doc = document;
        // Page 1 at scale 1 drives "fit width" and the page placeholders.
        const firstPage = await document.getPage(1);
        const viewport = firstPage.getViewport({ scale: 1 });
        firstPage.cleanup();
        if (disposed) return;
        setState({
          kind: "ready",
          doc: document,
          numPages: document.numPages,
          baseWidth: viewport.width,
          baseHeight: viewport.height,
          byteLength: opened.byteLength,
        });
      } catch (error) {
        if (disposed) return;
        // Wrong/missing passwords surface through onPassword, not as a hard error.
        if (errorName(error) === "PasswordException") return;
        setState({ kind: "error", message: describeError(error) });
      }
    })();

    return () => {
      disposed = true;
      passwordResolver.current = null;
      reading.abort();
      if (doc) void doc.destroy().catch(() => undefined);
      else if (task) void task.destroy().catch(() => undefined);
    };
  }, [source]);

  const submitPassword = useCallback((password: string) => {
    const resolve = passwordResolver.current;
    if (!resolve) return;
    passwordResolver.current = null;
    setState({ kind: "loading" });
    resolve(password);
  }, []);

  return { state, submitPassword };
}
