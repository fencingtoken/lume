/**
 * Data-layer find and scroll geometry for the virtualized DataTableView.
 *
 * The table mounts only the rows near the viewport, so the DOM text walk the
 * other read-only surfaces use (shared/domFind.ts) would miss every row off
 * screen. Matching runs over the model instead, with the same matcher, and the
 * view paints only the matches whose rows are mounted. DOM-free so it can be
 * unit tested.
 */
import { findTextMatches, type FindMatcherOptions } from "@/features/viewer/shared/domFind";
import type { TabularRow } from "./tableData";

/** Row of a match in the header cells (data rows are 0-based view indices). */
export const HEADER_ROW = -1;

export interface TableFindIndex {
  /** Every cell joined by "\n": headers first, then rows in view order. */
  text: string;
  /** Start offset of each cell in `text`, ascending. */
  starts: Int32Array;
  /** Row of each cell: HEADER_ROW for a header, else the index into the rows. */
  rows: Int32Array;
  cols: Int32Array;
}

export interface TableMatch {
  row: number;
  col: number;
  /** Offsets inside the cell text. */
  start: number;
  end: number;
}

/**
 * Builds the search buffer for headers and rows in their displayed order. Cells
 * are separated by a newline so `.` and whole-word boundaries stop at cell
 * edges; the DOM walk ran adjacent cells together.
 */
export function buildTableFindIndex(headers: readonly string[], rows: readonly TabularRow[]): TableFindIndex {
  let count = headers.length;
  for (const row of rows) count += row.cells.length;
  const starts = new Int32Array(count);
  const rowOf = new Int32Array(count);
  const colOf = new Int32Array(count);
  const chunks: string[] = [];
  let cursor = 0;
  let slot = 0;
  const push = (text: string, row: number, col: number) => {
    starts[slot] = cursor;
    rowOf[slot] = row;
    colOf[slot] = col;
    slot += 1;
    chunks.push(text);
    cursor += text.length + 1;
  };
  headers.forEach((header, col) => push(header, HEADER_ROW, col));
  rows.forEach((row, index) => row.cells.forEach((cell, col) => push(cell.text, index, col)));
  return { text: chunks.join("\n"), starts, rows: rowOf, cols: colOf };
}

/** Index of the cell whose text contains `offset` (binary search on starts). */
function cellAt(starts: Int32Array, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Matches in display order. A match that runs across a cell edge (only a
 * regexp can) is dropped, since no single cell can show it.
 */
export function findTableMatches(
  index: TableFindIndex,
  query: string,
  options: FindMatcherOptions,
): { matches: TableMatch[]; capped: boolean; invalid: boolean } {
  if (!query || index.starts.length === 0) return { matches: [], capped: false, invalid: false };
  const found = findTextMatches(index.text, query, options);
  const matches: TableMatch[] = [];
  for (const span of found.matches) {
    const cell = cellAt(index.starts, span.start);
    const cellStart = index.starts[cell]!;
    const cellEnd = cell + 1 < index.starts.length ? index.starts[cell + 1]! - 1 : index.text.length;
    if (span.end > cellEnd) continue;
    matches.push({
      row: index.rows[cell]!,
      col: index.cols[cell]!,
      start: span.start - cellStart,
      end: span.end - cellStart,
    });
  }
  return { matches, capped: found.capped, invalid: found.invalid };
}

/**
 * scrollTop that centres data row `row` when it is not comfortably inside the
 * band below the sticky header (`headHeight` tall), else null. Row i sits at
 * y = headHeight + i * rowHeight in the scroller.
 */
export function revealRowTop(
  row: number,
  rowHeight: number,
  headHeight: number,
  scrollTop: number,
  viewHeight: number,
): number | null {
  const top = headHeight + row * rowHeight;
  const band = Math.max(rowHeight, viewHeight - headHeight);
  const margin = Math.min(rowHeight * 2, band / 4);
  const visibleTop = scrollTop + headHeight + margin;
  const visibleBottom = scrollTop + viewHeight - margin;
  if (top >= visibleTop && top + rowHeight <= visibleBottom) return null;
  return Math.max(0, Math.round(top - headHeight - band / 2 + rowHeight / 2));
}
