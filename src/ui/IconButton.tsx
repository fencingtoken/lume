import { forwardRef, type ButtonHTMLAttributes } from "react";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  /** Set false for a native title instead of the styled floating tooltip. */
  tip?: string | false;
  tipPos?: "top" | "right";
  size?: "sm" | "md";
  /** Optional glyph size override, in px. */
  iconSize?: number;
  active?: boolean;
  variant?: "ghost" | "soft" | "danger";
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon: Icon, label, tip, tipPos, size = "md", iconSize, active, variant = "ghost", className, type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={tip === false ? label : undefined}
      data-tip={tip === false ? undefined : tip ?? label}
      data-tip-pos={tip === false ? undefined : tipPos}
      className={clsx(
        "lm-icon-btn",
        "lm-icon-btn--" + size,
        variant !== "ghost" && "lm-icon-btn--" + variant,
        active && "is-active",
        className,
      )}
      {...props}
    >
      <Icon size={iconSize ?? (size === "sm" ? 14 : 15.5)} strokeWidth={1.8} />
    </button>
  );
});
