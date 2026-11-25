import { useId } from "react";

// Same artwork as the app icon and favicon: cream crescent on the night-ink
// squircle. Geometry comes from scripts/assets/make-app-icon.py --print-svg
// (24-unit view, mark = 0.62 of the tile); regenerate and paste both paths if
// the icon changes. Colours are fixed on purpose: the brand does not follow
// the theme accent, and the ink tile keeps the cream mark legible on Paper and
// Linen as well as Ink and Slate.
const TILE =
  "M24 12C24 18.72 24 20.89 22.45 22.45C20.89 24 18.72 24 12 24C5.28 24 3.11 24 1.55 22.45C0 20.89 0 18.72 0 12C0 5.28 0 3.11 1.55 1.55C3.11 0 5.28 0 12 0C18.72 0 20.89 0 22.45 1.55C24 3.11 24 5.28 24 12Z";
const MOON = "M16.96 6.02A7.45 7.45 0 1 0 19.85 14.02A5.36 5.36 0 1 1 16.96 6.02Z";

export function Logo({ size = 20 }: { size?: number }) {
  const id = useId();
  const tile = `${id}-tile`;
  const moon = `${id}-moon`;
  return (
    <svg className="lume-logo" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={tile} x1="0" y1="0" x2="0" y2="24" gradientUnits="userSpaceOnUse">
          <stop stopColor="#2c3345" />
          <stop offset="1" stopColor="#131620" />
        </linearGradient>
        <linearGradient id={moon} x1="0" y1="4.5" x2="0" y2="19.5" gradientUnits="userSpaceOnUse">
          <stop stopColor="#fff6e6" />
          <stop offset="1" stopColor="#efcc9a" />
        </linearGradient>
      </defs>
      <path d={TILE} fill={`url(#${tile})`} />
      <path d={MOON} fill={`url(#${moon})`} />
    </svg>
  );
}
