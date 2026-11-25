import { useCallback, useEffect, useMemo, useState } from "react";
import { api, fileUrl } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { servedByFileProtocol } from "@/lib/lumeScheme";
import { readWholeFile } from "./rangeFetch";
import { base64ToBytes } from "./utils";

export type BinaryReadState<T> = { status: "loading" } | ({ status: "ready" } & T) | { status: "error"; error: string };

export interface BinaryBytes {
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  mime: string;
  name: string;
}

export interface BinaryBlob {
  /** Typed with the reported MIME type; empty for lume:// reads, which report none. */
  blob: Blob;
  size: number;
  mime: string;
  name: string;
}

export type BinaryFileState = BinaryReadState<BinaryBytes>;

/** fs_read_binary's default cap; the lume:// path keeps the same limit. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

async function readThroughIpc(path: string, maxBytes: number | undefined): Promise<BinaryBytes> {
  const file = await api.readBinary(path, maxBytes);
  return { bytes: base64ToBytes(file.dataBase64), size: file.size, mime: file.mime, name: file.name };
}

/**
 * Reads a workspace file. In the app, types lume:// serves come as raw bytes
 * in ranged slices: no base64 inflation, no JSON string and no decode loop on
 * the UI thread. Any failure there (an older native side, a file over the
 * limit) retries through fs_read_binary, which also words the errors.
 */
async function readFileBytes(path: string, maxBytes: number | undefined, signal: AbortSignal): Promise<BinaryBytes> {
  if (isTauri && servedByFileProtocol(path)) {
    try {
      const bytes = await readWholeFile(fileUrl(path), maxBytes ?? DEFAULT_MAX_BYTES, { signal });
      return { bytes, size: bytes.byteLength, mime: "", name: baseName(path) };
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  return readThroughIpc(path, maxBytes);
}

function toBlob(file: BinaryBytes): BinaryBlob {
  // The bytes are garbage once the Blob holds its own copy.
  return { blob: new Blob([file.bytes], { type: file.mime }), size: file.size, mime: file.mime, name: file.name };
}

const keepBytes = (file: BinaryBytes) => file;

/**
 * Keeps only the decoded form of a read: holding the base64 string as well
 * doubled peak memory for large files. `decode` must be stable (module-level).
 * A null path reads nothing (the caller uses another transport).
 */
function useBinaryRead<T>(path: string | null, maxBytes: number | undefined, decode: (file: BinaryBytes) => T) {
  const [state, setState] = useState<BinaryReadState<T>>({ status: "loading" });
  const [token, setToken] = useState(0);

  useEffect(() => {
    setState({ status: "loading" });
    if (path === null) return;
    let cancelled = false;
    const reading = new AbortController();
    readFileBytes(path, maxBytes, reading.signal)
      .then((file) => {
        if (cancelled) return;
        setState({ status: "ready", ...decode(file) });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({ status: "error", error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
      reading.abort();
    };
  }, [path, maxBytes, token, decode]);

  const reload = useCallback(() => setToken((value) => value + 1), []);
  // Stable between reads, so callbacks that depend on it do not churn.
  return useMemo(() => ({ ...state, reload }), [state, reload]);
}

/**
 * Bytes of a workspace file, for the PDF / DOCX / PPTX / XLSX / ZIP previews,
 * which cannot work from text.
 */
export function useBinaryFile(path: string | null, maxBytes?: number) {
  return useBinaryRead(path, maxBytes, keepBytes);
}

/**
 * A workspace file as a Blob, for previews that only need a blob URL (media).
 * Holding the Blob alone keeps one copy of a large video in memory, not two.
 */
export function useBinaryBlob(path: string | null, maxBytes?: number) {
  return useBinaryRead(path, maxBytes, toBlob);
}
