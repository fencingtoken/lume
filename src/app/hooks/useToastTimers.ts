import { useEffect } from "react";
import type { DraftNotice, WorkspaceNotice } from "@/types";

interface NoticeTimerOptions {
  fsNotice: number | null;
  dismissFsNotice: () => void;
  notice: WorkspaceNotice | null;
  dismissNotice: () => void;
  draftNotice: DraftNotice | null;
  dismissDraftNotice: () => void;
}

/** Auto-dismisses the watcher, open-result and draft toasts. */
export function useNoticeTimers({
  fsNotice,
  dismissFsNotice,
  notice,
  dismissNotice,
  draftNotice,
  dismissDraftNotice,
}: NoticeTimerOptions): void {
  useEffect(() => {
    if (fsNotice === null) return;
    const timer = window.setTimeout(() => dismissFsNotice(), 2000);
    return () => window.clearTimeout(timer);
  }, [fsNotice, dismissFsNotice]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => dismissNotice(), 2800);
    return () => window.clearTimeout(timer);
  }, [notice, dismissNotice]);

  // Draft recovery / overflow toast: "restored" is informational, overflow
  // warns that some unsaved text will not survive a restart.
  useEffect(() => {
    if (!draftNotice) return;
    const timer = window.setTimeout(
      () => dismissDraftNotice(),
      draftNotice.kind === "restored" ? 4500 : 9000,
    );
    return () => window.clearTimeout(timer);
  }, [draftNotice, dismissDraftNotice]);
}

/** Auto-dismisses the workspace error toast. */
export function useWorkspaceErrorTimer(
  workspaceError: string | null,
  setWorkspaceError: (message: string | null) => void,
): void {
  useEffect(() => {
    if (!workspaceError) return;
    const timer = window.setTimeout(() => setWorkspaceError(null), 8000);
    return () => window.clearTimeout(timer);
  }, [workspaceError, setWorkspaceError]);
}
