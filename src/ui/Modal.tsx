import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import clsx from "clsx";
import { IconButton } from "./IconButton";
import { MOTION, usePresence } from "../hooks/useMotion";
import { useT } from "@/i18n";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  className?: string;
  align?: "center" | "top";
}

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ open, onClose, title, subtitle, children, footer, size = "md", className, align = "center" }: ModalProps) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Keep the dialog mounted for one short exit beat so closing is not a cut.
  const layerRef = useRef<HTMLDivElement>(null);
  // Unmounts when the exit animation finishes (modalExit is the fallback floor).
  const { mounted, closing } = usePresence(open, MOTION.modalExit, layerRef);

  useEffect(() => {
    // usePresence mounts the panel one render after `open` flips, so wait for it.
    if (!open || !mounted) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const focusables = panel ? Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
    // Prefer the first control inside the body over the header close button:
    // a dialog whose close button steals focus also steals an immediate Enter,
    // turning "confirm the form" into "dismiss the dialog".
    const body = panel?.querySelector<HTMLElement>(".lm-modal__body");
    const bodyFocusables = body
      ? Array.from(body.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (element) => element.offsetParent !== null,
        )
      : [];
    const first = bodyFocusables[0] ?? panel;
    // Cleared on close, so a late timer cannot pull focus back into a dialog
    // that is already animating out.
    const focusTimer = window.setTimeout(() => first?.focus(), 10);
    let tabTimer = 0;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.offsetParent !== null,
      );
      if (items.length === 0) return;
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      if (event.shiftKey && document.activeElement === firstItem) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        firstItem.focus();
      } else {
        // WebKit (WKWebView with macOS "Keyboard navigation" off) skips plain
        // buttons on Tab, so the last stop it reaches can be a text field
        // before lastItem and the default move leaves the dialog. Catch that
        // after the move and wrap like the boundary cases above.
        window.clearTimeout(tabTimer);
        tabTimer = window.setTimeout(() => {
          if (panel.isConnected && !panel.contains(document.activeElement)) (event.shiftKey ? lastItem : firstItem).focus();
        }, 0);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.clearTimeout(tabTimer);
      window.removeEventListener("keydown", onKeyDown, true);
      previous?.focus?.();
    };
  }, [open, mounted]);

  if (!mounted) return null;

  return createPortal(
    <div
      ref={layerRef}
      className={clsx("lm-modal-layer", "lm-modal-layer--" + align, closing && "is-closing")}
      onMouseDown={closing ? undefined : onClose}
      aria-hidden={closing ? true : undefined}
    >
      <div
        ref={panelRef}
        className={clsx("lm-modal", "lm-modal--" + size, "lm-slide-up", closing && "is-closing", className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {title ? (
          <header className="lm-modal__header">
            <div className="lm-modal__titles">
              <h2 className="lm-modal__title" id={titleId}>
                {title}
              </h2>
              {subtitle ? <p className="lm-modal__subtitle">{subtitle}</p> : null}
            </div>
            <IconButton icon={X} label={t("common.close")} tip={undefined} onClick={onClose} />
          </header>
        ) : null}
        <div className="lm-modal__body">{children}</div>
        {footer ? <footer className="lm-modal__footer">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
