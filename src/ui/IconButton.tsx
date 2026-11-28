import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ButtonHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";
import { ICON, iconStroke, type IconPx } from "./icon";
import { MOTION } from "@/lib/motion";
import { tipWarmth } from "./tooltipWarmth";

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
  const showTimer = useRef<number | null>(null);
  // Whether this button's tip counts as visible in tipWarmth (set on show,
  // cleared on hide, so shown/hidden calls always pair up).
  const counted = useRef(false);
  useImperativeHandle(ref, () => buttonRef.current as HTMLButtonElement);

  const tipText = tip === false ? null : tip ?? label;
  const glyphSize: IconPx = iconSize ?? (size === "sm" ? ICON.sm : ICON.md);

  const placePortalTip = () => {
    showTimer.current = null;
    const element = buttonRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    if (!counted.current) {
      counted.current = true;
      tipWarmth.shown();
    }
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

  // Hover waits the intent delay unless a tip is showing or just closed
  // (tipWarmth); keyboard focus shows at once, as the reader asked for it.
  const showPortalTip = (immediate: boolean) => {
    if (!portalTip || !tipText || props.disabled) return;
    if (showTimer.current !== null) return;
    if (immediate || tipWarmth.isWarm()) {
      placePortalTip();
      return;
    }
    showTimer.current = window.setTimeout(placePortalTip, MOTION.hoverDelay);
  };

  const hidePortalTip = () => {
    if (!portalTip) return;
    if (showTimer.current !== null) {
      window.clearTimeout(showTimer.current);
      showTimer.current = null;
    }
    if (counted.current) {
      counted.current = false;
      tipWarmth.hidden();
    }
    setPortalTipState(null);
  };

  // Unmounting while a tip is up (a toolbar re-rendering away) still closes
  // it in tipWarmth, so the visible count never leaks.
  useEffect(
    () => () => {
      if (showTimer.current !== null) window.clearTimeout(showTimer.current);
      if (counted.current) {
        counted.current = false;
        tipWarmth.hidden();
      }
    },
    [],
  );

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
          showPortalTip(false);
        }}
        onMouseLeave={(event) => {
          props.onMouseLeave?.(event);
          hidePortalTip();
        }}
        onFocus={(event) => {
          props.onFocus?.(event);
          // A dialog's initial programmatic focus should not pop a tooltip;
          // only real hover / keyboard navigation does.
          if (event.relatedTarget) showPortalTip(true);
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
