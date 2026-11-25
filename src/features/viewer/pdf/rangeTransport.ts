import type { PdfJsModule } from "./pdfjs";
import { MAX_SLICE_BYTES, collectRange, fetchSlice, type FetchOptions } from "../shared/rangeFetch";

type RangeTransportBase = PdfJsModule["PDFDataRangeTransport"];

export interface RangeTransportOptions {
  url: string;
  /** Total file length, from the first ranged response. */
  length: number;
  /** The first bytes of the file, already fetched. */
  initialData: Uint8Array;
  /** A range could not be read: the document cannot finish loading. */
  onFailure: (error: unknown) => void;
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

/**
 * Feeds pdf.js from ranged lume:// requests, so only the parts of a document
 * that are displayed are ever read, and the native side never loads the whole
 * file. pdf.js accepts exactly one chunk per requested range, so a range
 * longer than the 8 MiB slice cap is assembled before it is delivered.
 */
export function createRangeTransport(Base: RangeTransportBase, options: RangeTransportOptions) {
  const controller = new AbortController();
  const fetchOptions: FetchOptions = { signal: controller.signal, fetch: options.fetch };
  // pdf.js keeps reading for the document's lifetime. A slice from a file
  // whose length differs from the one it opened is another file: its bytes
  // would be decoded with the old cross-reference table.
  const readSlice = (start: number, last: number) =>
    fetchSlice(options.url, start, Math.min(last, start + MAX_SLICE_BYTES - 1), fetchOptions).then((slice) => {
      if (slice.total !== options.length) throw new Error("The file changed while it was being read");
      return slice;
    });
  class LumeRangeTransport extends Base {
    requestDataRange(begin: number, end: number): void {
      collectRange(readSlice, begin, end).then(
        (chunk) => {
          if (controller.signal.aborted) return;
          // A short read means the file shrank; pdf.js would ask again forever.
          if (chunk.byteLength < end - begin) {
            options.onFailure(new Error("The file changed while it was being read"));
            return;
          }
          this.onDataRange(begin, chunk);
        },
        (error: unknown) => {
          if (!controller.signal.aborted) options.onFailure(error);
        },
      );
    }

    abort(): void {
      controller.abort();
    }
  }
  return new LumeRangeTransport(options.length, options.initialData);
}
