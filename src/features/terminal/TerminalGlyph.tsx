import { forwardRef } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";

/**
 * Lume's terminal mark: a window outline with a prompt chevron and an
 * underscore. Drawn on Lucide's 24px grid with Lucide's own frame metrics
 * (3px inset, 2px corner radius, as in PanelRight/AppWindow), so at the same
 * size and stroke it reads as a sibling of the rail's other icons.
 */
const Glyph = forwardRef<SVGSVGElement, LucideProps>(function TerminalGlyph(
  { size = 24, strokeWidth = 2, color = "currentColor", className, ...props },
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
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m7 9.5 2.5 2.5L7 14.5" />
      <path d="M12 15h5" />
    </svg>
  );
});

export const TerminalGlyph = Glyph as LucideIcon;