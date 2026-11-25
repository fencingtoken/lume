import { forwardRef } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";
import { ICON, iconStroke, type IconPx } from "./iconLadder";

export { ICON, ICON_SIZES, iconStroke, iconStrokePx, type IconPx } from "./iconLadder";

export interface LineIconProps extends Omit<LucideProps, "size" | "strokeWidth" | "absoluteStrokeWidth" | "ref"> {
  icon: LucideIcon;
  /** A ladder step; defaults to 14 (sm). */
  size?: IconPx;
}

/** A Lucide icon rendered on the ladder with the matching stroke. */
export const LineIcon = forwardRef<SVGSVGElement, LineIconProps>(function LineIcon(
  { icon: Glyph, size = ICON.sm, ...props },
  ref,
) {
  return <Glyph ref={ref} size={size} strokeWidth={iconStroke(size)} {...props} />;
});