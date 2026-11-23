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
      <rect x="2.2" y="3.4" width="19.6" height="17.2" rx="4.3" />
      <path d="M6.9 9.3 10 12 6.9 14.7" />
      <path d="M12.6 15.1h4.6" />
    </svg>
  );
});

export const TerminalGlyph = Glyph as LucideIcon;
