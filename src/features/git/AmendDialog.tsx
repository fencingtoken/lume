import { AlertTriangle } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Modal } from "@/ui/Modal";
import { LineIcon } from "@/ui/icon";

interface AmendDialogProps {
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Confirmation for amending a commit that is already on the remote branch.
 * The rewrite is fine locally, but anyone who pulled the old commit has to
 * resync, so it is never silent.
 */
export function AmendDialog({ open, busy, onCancel, onConfirm }: AmendDialogProps) {
  const t = useT();
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={t("git.amendPublishedTitle")}
      size="sm"
      className="git-amend-dialog"
      footer={
        <>
          <Button variant="ghost" size="sm" data-action="cancel-amend" onClick={onCancel}>
            {t("git.cancel")}
          </Button>
          <Button
            variant="danger"
            size="sm"
            data-action="confirm-amend"
            disabled={busy}
            onClick={onConfirm}
          >
            {t("git.amendPublishedConfirm")}
          </Button>
        </>
      }
    >
      <div className="git-discard-dialog__body" data-dialog="amend">
        <span className="git-discard-dialog__icon" aria-hidden="true">
          <LineIcon icon={AlertTriangle} size={20} />
        </span>
        <p>{t("git.amendPublishedBody")}</p>
      </div>
    </Modal>
  );
}
