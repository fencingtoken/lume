/**
 * Ranged reads over the lume:// file protocol. The native side answers one
 * Range per request with 206 and caps each slice at 8 MiB, so callers loop
 * from the returned Content-Range. Requests without a Range header make the
 * native side read the whole file into memory, so previews always send one.
 */

/** Largest slice the native protocol sends for one request. */
export const MAX_SLICE_BYTES = 8 * 1024 * 1024;

/** Binary preview types lume:// serves (mirrors the allowlist in protocol.rs). */
const PROTOCOL_EXTENSIONS = new Set([
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "xls",
  "xlsm",
  "xlsb",
  "ods",
  "mp4",
  "m4v",
  "mov",
  "webm",
  "mkv",
  "mp3",
  "m4a",
  "aac",
  "wav",
  "flac",
  "ogg",
  "oga",
  "opus",
]);

/** True when lume:// serves this file, so a preview can skip base64 IPC. */
export function servedByFileProtocol(path: string): boolean {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && PROTOCOL_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export interface ContentRange {
  /** Inclusive offsets of the bytes in the response. */
  start: number;
  end: number;
  /** Full resource length; null when the server sent "*". */
  total: number | null;
}

/** Parses "bytes 0-65535/1234567" (RFC 9110 section 14.4). */
export function parseContentRange(value: string | null): ContentRange | null {
  if (!value) return null;
  const match = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(value);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return null;
  return { start, end, total };
}

export interface Slice {
  start: number;
  /** Inclusive offset of the last byte in `bytes`. */
  end: number;
  total: number;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface FetchOptions {
  signal?: AbortSignal;
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

/** Thrown for HTTP failures; `status` lets callers tell 413/416 apart. */
export class RangeFetchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RangeFetchError";
    this.status = status;
  }
}

/** Fetches bytes start..=end. The answer may be shorter (slice cap, EOF). */
export async function fetchSlice(url: string, start: number, end: number, options: FetchOptions = {}): Promise<Slice> {
  const request = options.fetch ?? fetch;
  const response = await request(url, { headers: { Range: "bytes=" + start + "-" + end }, signal: options.signal });
  if (response.status === 200) {
    // A server that ignores Range sends everything: cut out the asked window.
    const whole = new Uint8Array(await response.arrayBuffer());
    const bytes = start === 0 && end + 1 >= whole.byteLength ? whole : whole.slice(start, end + 1);
    return { start, end: start + bytes.byteLength - 1, total: whole.byteLength, bytes };
  }
  if (response.status !== 206) {
    const detail = (await response.text().catch(() => "")).trim();
    throw new RangeFetchError(response.status, detail || "HTTP " + response.status);
  }
  const range = parseContentRange(response.headers.get("Content-Range"));
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!range || range.start !== start || range.total === null) {
    throw new RangeFetchError(206, "Unexpected Content-Range for bytes " + start + "-" + end);
  }
  return { start, end: start + bytes.byteLength - 1, total: range.total, bytes };
}

export type SliceReader = (start: number, end: number) => Promise<Slice>;

/**
 * Reads [begin, end) through `read`, continuing after every short slice.
 * Returns fewer bytes only when the resource ends first (it shrank). A single
 * slice that covers the window is returned as is, without a copy.
 */
export async function collectRange(read: SliceReader, begin: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
  if (end <= begin) return new Uint8Array(0);
  const first = await read(begin, end - 1);
  if (first.start !== begin) throw new RangeFetchError(206, "Unexpected slice start " + first.start);
  if (first.bytes.byteLength >= end - begin) return first.bytes.byteLength === end - begin ? first.bytes : first.bytes.slice(0, end - begin);
  const out = new Uint8Array(end - begin);
  out.set(first.bytes);
  let position = begin + first.bytes.byteLength;
  let total = first.total;
  while (position < end && position < total) {
    const slice = await read(position, end - 1);
    if (slice.start !== position || slice.bytes.byteLength === 0) {
      throw new RangeFetchError(206, "Unexpected slice at " + position);
    }
    const count = Math.min(slice.bytes.byteLength, end - position);
    out.set(slice.bytes.subarray(0, count), position - begin);
    position += count;
    total = slice.total;
  }
  return position === end ? out : out.slice(0, position - begin);
}

/** Reads [begin, end) of `url` in slices of at most MAX_SLICE_BYTES. */
export function readRange(url: string, begin: number, end: number, options: FetchOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  return collectRange((start, last) => fetchSlice(url, start, Math.min(last, start + MAX_SLICE_BYTES - 1), options), begin, end);
}

/** Thrown by readWholeFile before any body beyond the first slice is read. */
export class FileTooLargeError extends Error {
  readonly size: number;
  constructor(size: number) {
    super("File too large: " + size + " bytes");
    this.name = "FileTooLargeError";
    this.size = size;
  }
}

/** Completes [first.start, end) after `first` arrived, without fetching it again. */
export function continueRange(url: string, first: Slice, end: number, options: FetchOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  let pending: Slice | null = first;
  return collectRange(
    (start, last) => {
      if (pending && start === pending.start) {
        const slice = pending;
        pending = null;
        return Promise.resolve(slice);
      }
      return fetchSlice(url, start, Math.min(last, start + MAX_SLICE_BYTES - 1), options);
    },
    first.start,
    end,
  );
}

/**
 * The whole file behind `url`, read in ranged slices so the native side never
 * loads it into memory at once. Fails with FileTooLargeError after the first
 * slice when the file is larger than `limit`.
 */
export async function readWholeFile(url: string, limit: number, options: FetchOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  const first = await fetchSlice(url, 0, MAX_SLICE_BYTES - 1, options);
  if (first.total > limit) throw new FileTooLargeError(first.total);
  return continueRange(url, first, first.total, options);
}
