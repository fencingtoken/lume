import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileContent, Tab } from "@/types";
import { api } from "@/lib/ipc";
import { registerDraftFlusher } from "@/lib/drafts";
import { useAppStore } from "@/store/appStore";

export type SavePhase = "idle" | "saving" | "saved" | "error" | "conflict";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Whether the editor still holds exactly the text that was just written.
 *
 * `currentText` is read from the live editor after the write resolves. When the
 * viewer unmounted mid-save (a tab switch), there is no editor to ask: its
 * pending text was flushed into the store draft on unmount, so a draft that
 * differs from what was written means the user kept typing. Line endings are
 * ignored for that comparison because drafts keep the editor's LF text while
 * the write used the file's original EOL style.
 */
export function savedTextIsCurrent(
  savedText: string,
  currentText: string | null,
  draft: string | undefined,
): boolean {
  if (currentText !== null) return currentText === savedText;
  if (draft === undefined) return true;
  return normalizeEol(draft) === normalizeEol(savedText);
}

export interface SaveResultStore {
  drafts: Record<string, string>;
  markTabSaved: (tabId: string, mtime: number) => void;
  clearTabDraft: (tabId: string) => void;
  setTabSavedMtime: (tabId: string, mtime: number) => void;
}

/**
 * Apply a successful write to the tab store. When the editor moved on while
 * the write was in flight, keep the tab dirty with its newer draft and only
 * advance the save baseline so the next save starts from this mtime instead
 * of conflicting with Lume's own write.
 */
export function applySaveResult(
  store: SaveResultStore,
  tabId: string,
  mtime: number,
  savedText: string,
  currentText: string | null,
  draft: string | undefined,
): void {
  if (savedTextIsCurrent(savedText, currentText, draft)) {
    store.markTabSaved(tabId, mtime);
    store.clearTabDraft(tabId);
  } else {
    store.setTabSavedMtime(tabId, mtime);
  }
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
        applySaveResult(
          store,
          tabIdRef.current,
          result.mtime,
          text,
          getTextRef.current(),
          store.drafts[tabIdRef.current],
        );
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
 *
 * The store copies drafts into the persisted state file on its own debounce
 * (task-43). This hook only guards the shorter in-memory hop and flushes the
 * pending text on unmount, pagehide and beforeunload so a reload or quit cannot
 * drop the last keystrokes. `registerDraftFlusher` lets the native quit path
 * flush every mounted editor before it forces a persist.
 */
const DRAFT_HOP_MS = 200;

export function useDraftPersistence(tabId: string) {
  const timer = useRef<number | null>(null);
  const pending = useRef<string | null>(null);
  const cancel = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  /** Write the unflushed text into the store immediately. Returns true when it did. */
  const flushPending = useCallback(() => {
    cancel();
    const text = pending.current;
    pending.current = null;
    if (text === null) return false;
    useAppStore.getState().setTabDraft(tabId, text);
    return true;
  }, [cancel, tabId]);

  const schedule = useCallback(
    (text: string) => {
      pending.current = text;
      cancel();
      timer.current = window.setTimeout(() => {
        timer.current = null;
        pending.current = null;
        useAppStore.getState().setTabDraft(tabId, text);
      }, DRAFT_HOP_MS);
    },
    [cancel, tabId],
  );

  const flush = useCallback(
    (text: string | null) => {
      if (text !== null) {
        pending.current = null;
        cancel();
        useAppStore.getState().setTabDraft(tabId, text);
        return;
      }
      cancel();
      pending.current = null;
    },
    [cancel, tabId],
  );

  useEffect(() => {
    const unregister = registerDraftFlusher(() => {
      flushPending();
    });
    const onUnload = () => {
      // Flush first, then a forced persist: the store's own beforeunload handler
      // may already have run, so this second write is what carries the last text.
      if (flushPending()) void useAppStore.getState().persistNow(true);
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      unregister();
      // Flush on unmount (tab switch) before the viewer effect cleanup runs.
      flushPending();
      cancel();
    };
  }, [cancel, flushPending]);

  return useMemo(() => ({ schedule, flush, cancel }), [cancel, flush, schedule]);
}
