/**
 * Pure geometry for the virtualized explorer tree (docs/MOTION.md, "File
 * tree"). Rows are uniform: row i sits at y = i * rowHeight inside a spacer
 * of rows.length * rowHeight. DOM-free so it can be unit tested.
 */

export const DEFAULT_ROW_HEIGHT = 30;

export interface RowWindow {
  /** First rendered index (inclusive). */
  start: number;
  /** End of the rendered range (exclusive, not clamped to the row count). */
  end: number;
}

/**
 * Rows to render for a viewport whose top edge is `viewTop` px into the
 * tree: the visible rows plus about two screens above and below, snapped to
 * blocks so scrolling re-renders the tree only every few dozen rows. `end` is
 * not clamped to the row count, so a toggle that changes the count keeps the
 * same window.
 */
export function rowWindow(viewTop: number, viewHeight: number, rowHeight: number): RowWindow {
  const screen = Math.max(1, Math.ceil(viewHeight / rowHeight));
  const block = Math.max(8, screen);
  const overscan = screen * 2;
  const first = Math.floor(viewTop / rowHeight) - overscan;
  const last = Math.ceil((viewTop + viewHeight) / rowHeight) + overscan;
  return {
    start: Math.max(0, Math.floor(first / block) * block),
    end: Math.max(0, Math.ceil(last / block) * block),
  };
}

export interface WindowUpdate {
  window: RowWindow;
  /** Rows on screen are missing: commit now, in this frame. */
  urgent: boolean;
}

/**
 * The window to render after a scroll of `delta` px, or null to keep
 * `current`. Scrolling keeps a lead in the direction of travel that grows with
 * speed (a fling moves a screen per frame), so the window can be replaced off
 * the frame's critical path and still be in place before the compositor shows
 * those rows. `urgent` is set only when rows on screen are not rendered.
 * `delta` 0 (mount, resize) asks for rows on both sides.
 */
export function scrollWindow(
  current: RowWindow,
  viewTop: number,
  viewHeight: number,
  rowHeight: number,
  delta: number,
  count: number,
): WindowUpdate | null {
  if (viewHeight <= 0) return null;
  const screen = Math.max(1, Math.ceil(viewHeight / rowHeight));
  const speed = Math.abs(delta) / rowHeight;
  const first = Math.floor(viewTop / rowHeight);
  const last = Math.ceil((viewTop + viewHeight) / rowHeight);
  const visible = { start: Math.max(0, first), end: Math.min(count, last) };
  if (visible.end <= visible.start) return null;
  const urgent = !windowCovers(current, visible);
  if (delta === 0) {
    const margin = Math.ceil(screen / 2);
    const need = { start: Math.max(0, first - margin), end: Math.min(count, last + margin) };
    return windowCovers(current, need) ? null : { window: rowWindow(viewTop, viewHeight, rowHeight), urgent };
  }
  const down = delta > 0;
  // Rows that should already be there: the visible ones plus a lead of one
  // screen and two moves at the current speed.
  const lead = Math.ceil(screen + 2 * speed);
  const need = {
    start: Math.max(0, first - (down ? 0 : lead)),
    end: Math.min(count, last + (down ? lead : 0)),
  };
  if (windowCovers(current, need)) return null;
  // One screen past the lead: small batches keep each commit short.
  const far = Math.min(lead + screen, 6 * screen);
  return {
    window: {
      start: Math.max(0, first - (down ? screen : far)),
      end: Math.max(0, last + (down ? far : screen)),
    },
    urgent,
  };
}

/** True when `inner` (the rows needed now) lies inside `outer`. */
export function windowCovers(outer: RowWindow, inner: RowWindow): boolean {
  return outer.start <= inner.start && outer.end >= inner.end;
}

/**
 * Scroll anchoring: how far the viewport must move so the row the reader is
 * looking at stays put when `previous` becomes the list indexed by `next`.
 * `viewTop` is the tree-relative position of the viewport's top edge.
 *
 * - The anchor is the row under the top edge, so toggling a folder that is
 *   on screen never scrolls; only changes above the anchor do.
 * - If the anchor left the list (its folder collapsed above the viewport),
 *   the nearest surviving row before it moves to the top edge.
 * - A tree that ends above the viewport (multi-root: a root above the one
 *   being read) shifts by its own height change.
 */
export function anchorShift(
  previous: readonly { key: string }[],
  next: ReadonlyMap<string, number>,
  nextCount: number,
  viewTop: number,
  rowHeight: number,
): number {
  if (viewTop <= 0 || previous.length === 0) return 0;
  const anchor = Math.floor(viewTop / rowHeight);
  if (anchor >= previous.length) return (nextCount - previous.length) * rowHeight;
  const kept = next.get(previous[anchor].key);
  if (kept !== undefined) return (kept - anchor) * rowHeight;
  for (let index = anchor - 1; index >= 0; index -= 1) {
    const survivor = next.get(previous[index].key);
    if (survivor !== undefined) return survivor * rowHeight - viewTop;
  }
  return -viewTop;
}

/**
 * Indices to render, ascending: the window clamped to `count`, plus `extra`
 * rows outside it (the roving tab stop, rows a running slide still shows).
 */
export function renderIndices(window: RowWindow, count: number, extra: Iterable<number>): number[] {
  const end = Math.min(window.end, count);
  const start = Math.min(window.start, end);
  const before: number[] = [];
  const after: number[] = [];
  const seen = new Set<number>();
  for (const index of extra) {
    if (index < 0 || index >= count || (index >= start && index < end) || seen.has(index)) continue;
    seen.add(index);
    (index < start ? before : after).push(index);
  }
  before.sort((a, b) => a - b);
  after.sort((a, b) => a - b);
  const output = before;
  for (let index = start; index < end; index += 1) output.push(index);
  for (const index of after) output.push(index);
  return output;
}

/** Keeps `value` inside [low, high]. */
export function clampTo(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** Row height in px from the `--tree-row-h` custom property, with a fallback. */
export function parseRowHeight(raw: string): number {
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_ROW_HEIGHT;
}
