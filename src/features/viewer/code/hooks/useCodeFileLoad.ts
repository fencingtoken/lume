import { useEffect, type MutableRefObject } from "react";
import type { FileContent } from "@/types";
import type { TFn } from "@/i18n";
import { api } from "@/lib/ipc";
import { takePrefetchedFile } from "@/lib/filePrefetch";
import { useAppStore } from "@/store/appStore";
import { errorMessage } from "../useFileSave";

/** A file as it was in one commit (read-only revision tabs). */
export interface CodeRevision {
  rootPath: string;
  relPath: string;
  rev: string;
}

interface CodeFileLoadOptions {
  path: string;
  /** Load this revision through git_file_at instead of reading the disk. */
  revision?: CodeRevision | null;
  tabId: string;
  retryToken: number;
  tRef: MutableRefObject<TFn>;
  lastDocRef: MutableRefObject<string | null>;
  setStatus: (status: "loading" | "ready" | "error") => void;
  setContent: (content: FileContent | null) => void;
  setError: (error: string | null) => void;
  /** Closes panels and clears per-file view state before a new load. */
  onReset: () => void;
}

/** Loads the file (prefetched or read) and flushes the draft on unmount. */
export function useCodeFileLoad({
  path,
  revision = null,
  tabId,
  retryToken,
  tRef,
  lastDocRef,
  setStatus,
  setContent,
  setError,
  onReset,
}: CodeFileLoadOptions): void {
  // Flush the latest text when the viewer unmounts (tab switch); a real close
  // removes the tab first, so the store ignores the draft in that case.
  useEffect(() => {
    return () => {
      const state = useAppStore.getState();
      const live = state.tabs.find((item) => item.id === tabId);
      if (live?.dirty && lastDocRef.current !== null) state.setTabDraft(tabId, lastDocRef.current);
    };
  }, [tabId]);

  // Load the file whenever the path (or an explicit retry) changes.
  useEffect(() => {
    let cancelled = false;
    if (!path) {
      setContent(null);
      setError(tRef.current("code.unsupportedDesc"));
      setStatus("error");
      return;
    }
    setStatus("loading");
    setError(null);
    setContent(null);
    onReset();
    if (revision) {
      api
        .gitFileAt(revision.rootPath, revision.relPath, revision.rev)
        .then((file) => {
          if (cancelled) return;
          if (file.state !== "ok" && file.state !== "binary") {
            setError(tRef.current(("blame.reason." + file.state) as "blame.reason.missing"));
            setStatus("error");
            return;
          }
          setContent(revisionContent(path, revision.relPath, file.state === "binary" ? null : file.text, file.truncated));
          setStatus("ready");
        })
        .catch((reason) => {
          if (cancelled) return;
          setError(errorMessage(reason));
          setStatus("error");
        });
      return () => {
        cancelled = true;
      };
    }
    const prefetched = takePrefetchedFile(path);
    if (prefetched) {
      useAppStore.getState().setTabMtime(tabId, prefetched.mtime, prefetched.size);
      setContent(prefetched);
      setStatus("ready");
      return () => {
        cancelled = true;
      };
    }
    api
      .readFile(path)
      .then((result) => {
        if (cancelled) return;
        // Baseline mtime for optimistic saves and crash-recovered drafts.
        useAppStore.getState().setTabMtime(tabId, result.mtime, result.size);
        setContent(result);
        setStatus("ready");
      })
      .catch((reason) => {
        if (cancelled) return;
        setError(errorMessage(reason));
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [path, retryToken, revision?.rev, revision?.relPath, revision?.rootPath]);
}

/** FileContent shape of a revision's text (binary when text is null). */
function revisionContent(path: string, relPath: string, text: string | null, truncated: boolean): FileContent {
  const name = relPath.split("/").pop() ?? relPath;
  return {
    path,
    name,
    relPath,
    kind: text === null ? "binary" : "text",
    content: text,
    encoding: "UTF-8",
    size: text?.length ?? 0,
    truncated,
    eol: text?.includes("\r\n") ? "crlf" : "lf",
    lines: text === null ? 0 : text.split("\n").length,
    mtime: 0,
  };
}
