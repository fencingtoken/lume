import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/ipc";

export type BinaryFileState =
  | { status: "loading" }
  | {
      status: "ready";
      bytes: Uint8Array;
      size: number;
      mime: string;
      name: string;
    }
  | { status: "error"; error: string };

/**
 * Reads a workspace file through the scoped Rust binary command.
 * Used by PDF / DOCX / PPTX / XLSX / ZIP / media previews, which cannot work from text.
 * Only the decoded bytes are retained: keeping the base64 string as well doubled
 * peak memory for large files for no benefit.
 */
export function useBinaryFile(path: string, maxBytes?: number) {
  const [state, setState] = useState<BinaryFileState>({ status: "loading" });
  const [token, setToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    api
      .readBinary(path, maxBytes)
      .then((file) => {
        if (cancelled) return;
        const binary = atob(file.dataBase64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        setState({
          status: "ready",
          bytes,
          size: file.size,
          mime: file.mime,
          name: file.name,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({ status: "error", error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [path, maxBytes, token]);

  const reload = useCallback(() => setToken((value) => value + 1), []);
  return { ...state, reload };
}
