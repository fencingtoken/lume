import { forwardRef } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";

/**
 * Lume's terminal mark: a soft window outline with a prompt chevron and an
 * underscore. Drawn on the Lucide 24px grid so it sits next to the rail's
 * other stroke icons, but deliberately quieter than Lucide's Terminal glyph.
 */
const Glyph = forwardRef<SVGSVGElement, LucideProps>(function TerminalGlyph(
  { size = 20, strokeWidth = 1.8, color = "currentColor", className, ...props },
  ref,
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      data-terminal-glyph="true"
      aria-hidden="true"
      {...props}
    >
      <rect x="2.9" y="4.4" width="18.2" height="15.2" rx="3.9" />
      <path d="M7.15 9.8 9.95 12.3 7.15 14.8" />
      <path d="M12.4 14.95h4.15" />
    </svg>
  );
});

export const TerminalGlyph = Glyph as LucideIcon;
