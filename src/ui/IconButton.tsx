import {
  forwardRef,
  useImperativeHandle,
  useRef,
  useState,
  type ButtonHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";
import { ICON, iconStroke, type IconPx } from "./icon";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  /** Set false for a native title instead of the styled floating tooltip. */
  tip?: string | false;
  tipPos?: "top" | "right";
  /** Render the tooltip in a body portal so scroll containers cannot clip it. */
  portalTip?: boolean;
  /** sm renders a 14px glyph, md a 16px glyph (see ./icon for the ladder). */
  size?: "sm" | "md";
  /** Glyph size override; must be a ladder step. The rail uses 20. */
  iconSize?: IconPx;
  active?: boolean;
  variant?: "ghost" | "soft" | "danger";
}

interface PortalTipState {
  left: number;
  top: number;
  side: "bottom" | "right";
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    icon: Icon,
    label,
    tip,
    tipPos,
    portalTip = true,
    size = "md",
    iconSize,
    active,
    variant = "ghost",
    className,
    type = "button",
    ...props
  },
  ref,
) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [portalTipState, setPortalTipState] = useState<PortalTipState | null>(null);
  useImperativeHandle(ref, () => buttonRef.current as HTMLButtonElement);

  const tipText = tip === false ? null : tip ?? label;
  const glyphSize: IconPx = iconSize ?? (size === "sm" ? ICON.sm : ICON.md);

  const showPortalTip = () => {
    if (!portalTip || !tipText || props.disabled) return;
    const element = buttonRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    if (tipPos === "right") {
      setPortalTipState({ left: rect.right + 8, top: rect.top + rect.height / 2, side: "right" });
      return;
    }
    const left = Math.min(
      Math.max(rect.left + rect.width / 2, 92),
      window.innerWidth - 92,
    );
    setPortalTipState({ left, top: rect.bottom + 7, side: "bottom" });
  };

  const hidePortalTip = () => {
    if (portalTip) setPortalTipState(null);
  };

  return (
    <>
      <button
        ref={buttonRef}
        type={type}
        aria-label={label}
        title={tip === false ? label : undefined}
        data-tip={portalTip || tip === false ? undefined : tipText}
        data-tip-pos={portalTip || tip === false ? undefined : tipPos}
        className={clsx(
          "lm-icon-btn",
          "lm-icon-btn--" + size,
          variant !== "ghost" && "lm-icon-btn--" + variant,
          active && "is-active",
          className,
        )}
        {...props}
        onMouseEnter={(event) => {
          props.onMouseEnter?.(event);
          showPortalTip();
        }}
        onMouseLeave={(event) => {
          props.onMouseLeave?.(event);
          hidePortalTip();
        }}
        onFocus={(event) => {
          props.onFocus?.(event);
          // A dialog's initial programmatic focus should not pop a tooltip;
          // only real hover / keyboard navigation does.
          if (event.relatedTarget) showPortalTip();
        }}
        onBlur={(event) => {
          props.onBlur?.(event);
          hidePortalTip();
        }}
        onClick={(event) => {
          props.onClick?.(event);
          hidePortalTip();
        }}
      >
        <Icon size={glyphSize} strokeWidth={iconStroke(glyphSize)} />
      </button>
      {portalTipState && tipText
        ? createPortal(
            <div
              className={
                "lm-portal-tip" + (portalTipState.side === "right" ? " lm-portal-tip--right" : "")
              }
              role="tooltip"
              style={{ left: portalTipState.left, top: portalTipState.top }}
            >
              {tipText}
            </div>,
            document.body,
          )
        : null}
    </>
  );
});
