import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/ui/Button";
import { Modal } from "@/ui/Modal";
import { TextField } from "@/ui/TextField";
import { LineIcon } from "@/ui/icon";

interface PromptDialogProps {
  open: boolean;
  title: ReactNode;
  description?: ReactNode;
  label: string;
  placeholder?: string;
  hint?: ReactNode;
  initialValue?: string;
  confirmLabel: string;
  danger?: boolean;
  /** Return a localized message to block submission. */
  validate?: (value: string) => string | null;
  /** Throw to show the error inline and keep the dialog open. */
  onSubmit: (value: string) => Promise<void> | void;
  onClose: () => void;
}

/**
 * One-input dialog used for "New file/folder", "Rename" and "Move".
 *
 * Enter confirms, Escape cancels (Modal owns the key handler), the default value
 * is selected on open, and both client-side validation and errors thrown by the
 * native command render inline above the footer without closing the dialog.
 */
export function PromptDialog({
  open,
  title,
  description,
  label,
  placeholder,
  hint,
  initialValue = "",
  confirmLabel,
  danger,
  validate,
  onSubmit,
  onClose,
}: PromptDialogProps) {
  const t = useT();
  const formId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Reset on each open (the dialog stays mounted during its exit animation).
  useEffect(() => {
    if (!open) return;
    setValue(initialValue);
    setError(null);
    setBusy(false);
    const timer = window.setTimeout(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    }, 40);
    return () => window.clearTimeout(timer);
  }, [open, initialValue]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const message = validate ? validate(value) : null;
    if (message) {
      setError(message);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value);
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
      subtitle={description}
      size="sm"
      className="explorer-dialog"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            size="sm"
            type="submit"
            form={formId}
            disabled={busy}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form id={formId} className="explorer-dialog__form" onSubmit={handleSubmit} noValidate>
        <label className="explorer-dialog__label" htmlFor={formId + "-input"}>
          {label}
        </label>
        <TextField
          ref={inputRef}
          id={formId + "-input"}
          inputSize="md"
          value={value}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? formId + "-error" : hint ? formId + "-hint" : undefined}
          onChange={(event) => {
            setValue(event.target.value);
            if (error) setError(null);
          }}
        />
        {hint ? (
          <p className="explorer-dialog__hint" id={formId + "-hint"}>
            {hint}
          </p>
        ) : null}
        {error ? (
          <p className="explorer-dialog__error" id={formId + "-error"} role="alert">
            <LineIcon icon={CircleAlert} size={12} aria-hidden="true" />
            <span>{error}</span>
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
