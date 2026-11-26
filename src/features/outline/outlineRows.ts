/**
 * Pure geometry for the virtualized outline list. Rows are uniform: row i
 * starts at `offset + i * pitch` in the scroller, where `pitch` is
 * --outline-row-h (the row plus its 1px gap) and `offset` the list's top
 * padding. DOM-free so it can be unit tested; the window logic itself is the
 * explorer tree's (src/features/explorer/virtualRows.ts).
 */

/** Gap between two rows, included in the pitch but not in the row box. */
export const ROW_GAP = 1;
/** --outline-row-h at the standard interface text size. */
export const DEFAULT_PITCH = 32;

/** Pitch in px from the `--outline-row-h` custom property, with a fallback. */
export function parsePitch(raw: string): number {
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > ROW_GAP ? value : DEFAULT_PITCH;
}

/** Height of the row spacer: every row, without a trailing gap. */
export function listHeight(count: number, pitch: number): number {
  return count > 0 ? count * pitch - ROW_GAP : 0;
}

/**
 * The scrollTop that brings row `index` into view the way
 * scrollIntoView({ block: "nearest" }) does, or null when it is already
 * fully visible (or the viewport is not measured yet).
 */
export function revealScrollTop(
  index: number,
  pitch: number,
  offset: number,
  scrollTop: number,
  viewHeight: number,
): number | null {
  if (index < 0 || viewHeight <= 0) return null;
  const top = offset + index * pitch;
  const bottom = top + pitch - ROW_GAP;
  if (top < scrollTop) return top;
  if (bottom > scrollTop + viewHeight) return bottom - top > viewHeight ? top : bottom - viewHeight;
  return null;
}
