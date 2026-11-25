import { useEffect, useState, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Modal } from "@/ui/Modal";
import { LineIcon } from "@/ui/icon";

interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** Extra warning rendered above the buttons (e.g. unsaved tabs). */
  warning?: ReactNode;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}

/**
 * Reusable confirmation dialog. Keeps the modal open and shows the error inline
 * when the action rejects, so a failed native command never looks like success.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  danger,
  warning,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setBusy(false);
    setError(null);
  }, [open]);

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={busy ? () => undefined : onClose}
      title={title}
      size="sm"
      className="explorer-dialog"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant={danger ? "danger" : "primary"} size="sm" disabled={busy} onClick={() => void confirm()}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {description ? <div className="explorer-dialog__desc">{description}</div> : null}
      {warning ? (
        <div className="explorer-dialog__warning" role="note">
          <LineIcon icon={CircleAlert} size={14} aria-hidden="true" />
          <span>{warning}</span>
        </div>
      ) : null}
      {error ? (
        <p className="explorer-dialog__error" role="alert">
          <LineIcon icon={CircleAlert} size={12} aria-hidden="true" />
          <span>{error}</span>
        </p>
      ) : null}
    </Modal>
  );
}
