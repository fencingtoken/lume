import { useT } from "@/i18n";
import { formatBytes } from "@/lib/format";
import type { DraftNotice, WorkspaceNotice } from "@/types";

interface AppToastsProps {
  workspaceError: string | null;
  setWorkspaceError: (message: string | null) => void;
  notice: WorkspaceNotice | null;
  dismissNotice: () => void;
  fsNotice: number | null;
  dismissFsNotice: () => void;
  draftNotice: DraftNotice | null;
  dismissDraftNotice: () => void;
}

/** Bottom-edge toasts: workspace error, open result, watcher update, drafts. */
export function AppToasts({
  workspaceError,
  setWorkspaceError,
  notice,
  dismissNotice,
  fsNotice,
  dismissFsNotice,
  draftNotice,
  dismissDraftNotice,
}: AppToastsProps) {
  const t = useT();
  return (
    <>
    {workspaceError ? (
      <div className="app-toast" role="alert">
        <span className="app-toast__text">{workspaceError}</span>
        <button type="button" className="app-toast__close" onClick={() => setWorkspaceError(null)} aria-label={t("common.close")}>
          ×
        </button>
      </div>
    ) : null}
    {notice ? (
      <div
        className="app-toast"
        style={workspaceError ? { bottom: "calc(var(--statusbar-h) + 58px)" } : undefined}
        role="status"
        aria-live="polite"
      >
        <span className="app-toast__text">
          {notice.kind === "workspace-opened"
            ? notice.skipped > 0
              ? t("open.openedWorkspaceSkipped", { count: notice.count, skipped: notice.skipped })
              : t("open.openedWorkspace", { count: notice.count })
            : notice.skipped > 0
              ? t("open.openedFoldersSkipped", { count: notice.count, skipped: notice.skipped })
              : t("open.openedFolders", { count: notice.count })}
        </span>
        <button
          type="button"
          className="app-toast__close"
          onClick={() => dismissNotice()}
          aria-label={t("common.close")}
        >
          ×
        </button>
      </div>
    ) : null}
    {fsNotice !== null ? (
      <div
        className="app-toast"
        // Stack above a workspace error toast so a failed read never hides it.
        style={workspaceError ? { bottom: "calc(var(--statusbar-h) + 58px)" } : undefined}
        role="status"
        aria-live="polite"
        title={t("watch.updatedHint")}
      >
        <span className="app-toast__text">{t("watch.updated")}</span>
        <button
          type="button"
          className="app-toast__close"
          onClick={() => dismissFsNotice()}
          aria-label={t("common.close")}
        >
          ×
        </button>
      </div>
    ) : null}
    {draftNotice ? (
      <div
        className="app-toast app-toast--draft"
        // Keep clear of the error / notice / watcher toasts at the same edge.
        style={
          workspaceError || notice || fsNotice !== null
            ? { bottom: "calc(var(--statusbar-h) + 58px)" }
            : undefined
        }
        role="status"
        aria-live="polite"
      >
        <span className="app-toast__text">
          {draftNotice.kind === "restored"
            ? t("edit.draftRestoredCount", { count: draftNotice.count })
            : draftNotice.kind === "size"
              ? t("edit.draftTooLarge", {
                  count: draftNotice.count,
                  size: formatBytes(draftNotice.limit),
                })
              : t("edit.draftTooMuch", {
                  count: draftNotice.count,
                  size: formatBytes(draftNotice.limit),
                })}
        </span>
        <button
          type="button"
          className="app-toast__close"
          onClick={() => dismissDraftNotice()}
          aria-label={t("common.close")}
        >
          ×
        </button>
      </div>
    ) : null}
    </>
  );
}
