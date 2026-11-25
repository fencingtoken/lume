import { useEffect, type MutableRefObject } from "react";
import type { FileContent } from "@/types";
import type { TFn } from "@/i18n";
import { api } from "@/lib/ipc";
import { takePrefetchedFile } from "@/lib/filePrefetch";
import { useAppStore } from "@/store/appStore";
import { errorMessage } from "../useFileSave";

interface CodeFileLoadOptions {
  path: string;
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
    const prefetched = takePrefetchedFile(path);
    if (prefetched) {
      useAppStore.getState().setTabMtime(tabId, prefetched.mtime);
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
        useAppStore.getState().setTabMtime(tabId, result.mtime);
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
  }, [path, retryToken]);
}
