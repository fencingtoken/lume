/**
 * Lume's icon ladder: the only sizes a line icon may render at, in CSS px.
 * Integers only, so 1x displays never resample a glyph across half pixels.
 *
 *   10  micro  status badges (ahead/behind arrows, tiny meta marks)
 *   12  xs     status bar, inline chevrons, row status marks
 *   14  sm     menus, panel headers, sm buttons, text-button icons
 *   16  md     title bar / toolbar buttons, tab non-file icons, settings nav
 *   20  lg     activity rail, compact empty states
 *   24  xl     empty-state and drop-zone illustrations
 */
export const ICON_SIZES = [10, 12, 14, 16, 20, 24] as const;
export type IconPx = (typeof ICON_SIZES)[number];

export const ICON = { micro: 10, xs: 12, sm: 14, md: 16, lg: 20, xl: 24 } as const satisfies Record<
  string,
  IconPx
>;

/**
 * Rendered stroke, in px. Lucide draws on a 24-unit grid, so the stroke a
 * user sees is strokeWidth * size / 24. The rule: rendered stroke grows with
 * the glyph at size / 12, floored at 1px (one device pixel at 1x, below which
 * strokes go grey) and capped at 1.5px (larger glyphs stay quiet next to text).
 *
 *   10 -> 1.00px (strokeWidth 2.4)   16 -> 1.33px (2.0)
 *   12 -> 1.00px (2.0)               20 -> 1.50px (1.8)
 *   14 -> 1.17px (2.0)               24 -> 1.50px (1.5)
 */
export function iconStrokePx(size: IconPx): number {
  return Math.min(1.5, Math.max(1, size / 12));
}

/** The Lucide strokeWidth that renders iconStrokePx(size) at that size. */
export function iconStroke(size: IconPx): number {
  return Math.round(((iconStrokePx(size) * 24) / size) * 100) / 100;
}
