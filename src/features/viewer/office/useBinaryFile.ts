import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/ipc";

export type BinaryFileState =
  | { status: "loading" }
  | {
      status: "ready";
      base64: string;
      bytes: Uint8Array;
      size: number;
      mime: string;
      name: string;
    }
  | { status: "error"; error: string };

/**
 * Reads a workspace file through the scoped Rust binary command.
 * Used by PDF / DOCX / PPTX / ZIP / media previews, which cannot work from text.
 */
export function useBinaryFile(
  path: string,
  maxBytes?: number,
  options?: { keepBase64?: boolean },
) {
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
          // Office viewers only need the decoded bytes; keeping the base64 string
          // would double peak memory for large PDFs. Media asks for it explicitly.
          base64: options?.keepBase64 ? file.dataBase64 : "",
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
  }, [path, maxBytes, options?.keepBase64, token]);

  const reload = useCallback(() => setToken((value) => value + 1), []);
  return { ...state, reload };
}
