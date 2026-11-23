import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileContent, Tab } from "@/types";
import { api } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";

export type SavePhase = "idle" | "saving" | "saved" | "error" | "conflict";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

interface FileSaveOptions {
  tab: Tab;
  path: string;
  /** mtime of the version the editor loaded, used for optimistic writes. */
  initialMtime?: number;
  /** Current editor text; null/undefined means "nothing to save yet". */
  getText: () => string | null;
  /** Replace the viewer content with a freshly read file (conflict reload). */
  onReload: (file: FileContent) => void;
}

export interface FileSave {
  phase: SavePhase;
  /** Human-readable failure message; CONFLICT: prefix stripped. */
  error: string | null;
  conflict: boolean;
  save: (overwrite?: boolean) => Promise<void>;
  reload: () => Promise<void>;
  dismiss: () => void;
  /** mtime of the last successfully saved version (for tests/debugging). */
  savedMtime: number | undefined;
}

/**
 * Save lifecycle shared by the code editor and the Markdown source editor:
 * optimistic mtime writes, CONFLICT detection, dirty bookkeeping, drafts and
 * external-change notices. The viewer owns the CodeMirror instance; this hook
 * never touches the DOM.
 */
export function useFileSave({ tab, path, initialMtime, getText, onReload }: FileSaveOptions): FileSave {
  const savedMtimeRef = useRef<number | undefined>(initialMtime);
  const [phase, setPhase] = useState<SavePhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const savedTimer = useRef<number | null>(null);
  const getTextRef = useRef(getText);
  getTextRef.current = getText;
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;
  const tabIdRef = useRef(tab.id);
  tabIdRef.current = tab.id;

  useEffect(() => {
    if (typeof initialMtime === "number") savedMtimeRef.current = initialMtime;
  }, [initialMtime]);

  useEffect(() => {
    return () => {
      if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    };
  }, []);

  const flashSaved = useCallback(() => {
    setPhase("saved");
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    savedTimer.current = window.setTimeout(() => {
      savedTimer.current = null;
      setPhase((current) => (current === "saved" ? "idle" : current));
    }, 1600);
  }, []);

  const save = useCallback(
    async (overwrite = false) => {
      const text = getTextRef.current();
      if (text === null || busyRef.current) return;
      busyRef.current = true;
      if (savedTimer.current !== null) {
        window.clearTimeout(savedTimer.current);
        savedTimer.current = null;
      }
      setPhase("saving");
      setError(null);
      try {
        const result = await api.writeFile(path, text, overwrite ? undefined : savedMtimeRef.current);
        savedMtimeRef.current = result.mtime;
        const store = useAppStore.getState();
        store.markTabSaved(tabIdRef.current, result.mtime);
        store.clearTabDraft(tabIdRef.current);
        flashSaved();
      } catch (cause) {
        const message = errorMessage(cause);
        setError(message.replace(/^CONFLICT:\s*/, ""));
        setPhase(message.startsWith("CONFLICT:") ? "conflict" : "error");
      } finally {
        busyRef.current = false;
      }
    },
    [flashSaved, path],
  );

  const reload = useCallback(async () => {
    try {
      const file = await api.readFile(path);
      if (file.kind !== "text" || typeof file.content !== "string") {
        setPhase("error");
        setError("This file cannot be edited as text");
        return;
      }
      savedMtimeRef.current = file.mtime;
      onReloadRef.current(file);
      const store = useAppStore.getState();
      store.markTabSaved(tabIdRef.current, file.mtime);
      store.clearTabDraft(tabIdRef.current);
      setPhase("idle");
      setError(null);
    } catch (cause) {
      setPhase("error");
      setError(errorMessage(cause));
    }
  }, [path]);

  const dismiss = useCallback(() => {
    setPhase("idle");
    setError(null);
  }, []);

  // Save commands (Cmd+S, native File > Save, palette) bump tab.saveToken.
  const lastToken = useRef(tab.saveToken ?? 0);
  useEffect(() => {
    const token = tab.saveToken ?? 0;
    if (token === lastToken.current) return;
    lastToken.current = token;
    void save();
  }, [tab.saveToken, save]);

  return {
    phase,
    error,
    conflict: phase === "conflict",
    save,
    reload,
    dismiss,
    savedMtime: savedMtimeRef.current,
  };
}

/**
 * Debounced draft persistence: typed text lands in the store so switching tabs
 * (which unmounts the viewer) cannot lose unsaved edits.
 */
export function useDraftPersistence(tabId: string) {
  const timer = useRef<number | null>(null);
  const cancel = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const schedule = useCallback(
    (text: string) => {
      cancel();
      timer.current = window.setTimeout(() => {
        timer.current = null;
        useAppStore.getState().setTabDraft(tabId, text);
      }, 180);
    },
    [cancel, tabId],
  );

  const flush = useCallback(
    (text: string | null) => {
      cancel();
      if (text !== null) useAppStore.getState().setTabDraft(tabId, text);
    },
    [cancel, tabId],
  );

  useEffect(() => cancel, [cancel]);

  return useMemo(() => ({ schedule, flush, cancel }), [cancel, flush, schedule]);
}
