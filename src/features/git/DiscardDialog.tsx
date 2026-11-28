import { AlertTriangle, CircleAlert } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Modal } from "@/ui/Modal";
import { LineIcon } from "@/ui/icon";

export interface DiscardRequest {
  workspaceId: string;
  rootPath: string;
  paths: string[];
  trackedCount: number;
  untrackedCount: number;
}

interface DiscardDialogProps {
  request: DiscardRequest | null;
  busy: boolean;
  /** Failure of the last confirm; the dialog stays open and shows it. */
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Confirmation for destructive git actions. Tracked files lose their unstaged
 * edits (restored from the index, not recoverable); untracked files go to the
 * system Trash. The dialog names the counts instead of a generic prompt.
 */
export function DiscardDialog({ request, busy, error, onCancel, onConfirm }: DiscardDialogProps) {
  const t = useT();
  const untrackedOnly = Boolean(request && request.trackedCount === 0 && request.untrackedCount > 0);
  const title = untrackedOnly ? t("git.deleteTitle") : t("git.discardTitle");
  return (
    <Modal
      open={Boolean(request)}
      onClose={onCancel}
      title={title}
      size="sm"
      className="git-discard-dialog"
      footer={
        <>
          <Button variant="ghost" size="sm" data-action="cancel-discard" onClick={onCancel}>
            {t("git.cancel")}
          </Button>
          <Button
            variant="danger"
            size="sm"
            data-action="confirm-discard"
            disabled={!request || busy}
            onClick={onConfirm}
          >
            {untrackedOnly ? t("git.confirmDelete") : t("git.confirmDiscard")}
          </Button>
        </>
      }
    >
      {request ? (
        <div className="git-discard-dialog__body" data-dialog="discard">
          <span className="git-discard-dialog__icon" aria-hidden="true">
            <LineIcon icon={AlertTriangle} size={20} />
          </span>
          {request.trackedCount > 0 ? (
            <p>
              {request.trackedCount === 1
                ? t("git.discardTrackedBodyOne")
                : t("git.discardTrackedBody", { n: request.trackedCount })}
            </p>
          ) : null}
          {request.untrackedCount > 0 ? (
            <p>
              {request.untrackedCount === 1
                ? t("git.discardUntrackedBodyOne")
                : t("git.discardUntrackedBody", { n: request.untrackedCount })}
            </p>
          ) : null}
          {request.trackedCount > 0 ? (
            <p className="git-discard-dialog__warning">{t("git.discardWarning")}</p>
          ) : null}
          {error ? (
            <p className="git-discard-dialog__warning" role="alert" data-discard-error>
              <LineIcon icon={CircleAlert} size={12} aria-hidden="true" /> {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
