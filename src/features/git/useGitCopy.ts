import { useCallback, useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/ipc";

export type GitToastTone = "ok" | "error";

export interface GitCopyToast {
  id: number;
  message: string;
  tone: GitToastTone;
}

/**
 * Clipboard feedback for the git surfaces. Copy actions close their menu
 * immediately, so the confirmation lives in a short-lived inline toast rather
 * than in the menu itself.
 */
export function useGitCopy() {
  const [toast, setToast] = useState<GitCopyToast | null>(null);
  const timer = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearTimer();
    setToast(null);
  }, [clearTimer]);

  const show = useCallback(
    (message: string, tone: GitToastTone = "ok") => {
      clearTimer();
      setToast({ id: Date.now(), message, tone });
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setToast(null);
      }, tone === "error" ? 3600 : 2000);
    },
    [clearTimer],
  );

  /** Copy text and confirm with a toast; resolves false when the copy failed. */
  const copy = useCallback(
    async (text: string, success: string, failure: string): Promise<boolean> => {
      // copyText never rejects; it resolves false when nothing reached the clipboard.
      const copied = await copyText(text);
      show(copied ? success : failure, copied ? "ok" : "error");
      return copied;
    },
    [show],
  );

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  return { toast, show, copy, dismiss };
}
