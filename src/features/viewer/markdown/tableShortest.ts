import { countLines } from "./textMetrics";

/** One cell as the layout needs it: its measured break units and padding. */
export interface CellProfile {
  units: number[];
  /** True where a unit is whitespace (hangs, never forces a break). */
  spaces?: boolean[];
  padX: number;
}

/** More lines than this is never worth it; a cell that tall reads as broken. */
const MAX_LINES = 8;

/**
 * Narrowest column width at which the cell needs at most the given lines.
 * countLines is monotone in the width, so a binary search is enough.
 */
export function widthForLines(cell: CellProfile, lines: number): number {
  const total = Math.ceil(cell.units.reduce((a, b) => a + b, 0));
  // Never narrower than the widest word: the model lets an oversized unit take
  // a line of its own, but the browser would break or overflow it.
  let low = 0;
  cell.units.forEach((width, index) => {
    if (!cell.spaces?.[index]) low = Math.max(low, Math.ceil(width));
  });
  let high = Math.max(low, total);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (countLines(cell.units, mid, cell.spaces) <= lines) high = mid;
    else low = mid + 1;
  }
  return low + cell.padX;
}

export interface ShortestTable {
  widths: number[];
  /** Height in lines: the sum of the tallest cell of every row. */
  lines: number;
}

function needTable(rows: CellProfile[][]): number[][][] {
  return rows.map((row) =>
    row.map((cell) => {
      const out: number[] = [];
      for (let lines = 1; lines <= MAX_LINES; lines += 1) out.push(widthForLines(cell, lines));
      return out;
    }),
  );
}

/**
 * A good layout, fast: every row gets a line budget, the columns take what the
 * budgeted rows need, and the search raises the row whose extra line frees the
 * most width until the table fits; a give-back pass then returns lines that are
 * no longer needed. Greedy, so not proven shortest, but cheap and predictable.
 */
export function shortestTable(rows: CellProfile[][], total: number, floors: number[] = []): ShortestTable | null {
  const rowCount = rows.length;
  const columnCount = rows[0]?.length ?? 0;
  if (rowCount === 0 || columnCount === 0) return null;
  if (rows.some((row) => row.length !== columnCount)) return null;
  const floor = (column: number) => Math.max(0, floors[column] ?? 0);
  const need = needTable(rows);

  const widthsFor = (budget: number[]) => {
    const widths: number[] = [];
    for (let column = 0; column < columnCount; column += 1) {
      let width = floor(column);
      for (let row = 0; row < rowCount; row += 1) width = Math.max(width, need[row][column][budget[row] - 1]);
      widths.push(width);
    }
    return widths;
  };
  const sumOf = (widths: number[]) => widths.reduce((a, b) => a + b, 0);

  const budget = new Array<number>(rowCount).fill(1);
  let widths = widthsFor(budget);
  while (sumOf(widths) > total) {
    let pick = -1;
    let pickSaving = -1;
    for (let row = 0; row < rowCount; row += 1) {
      if (budget[row] >= MAX_LINES) continue;
      const candidate = budget.slice();
      candidate[row] += 1;
      const saving = sumOf(widths) - sumOf(widthsFor(candidate));
      if (saving > pickSaving) {
        pick = row;
        pickSaving = saving;
      }
    }
    if (pick < 0) return null;
    budget[pick] += 1;
    widths = widthsFor(budget);
  }

  // Give back lines that are no longer needed once the table fits.
  let improved = true;
  while (improved) {
    improved = false;
    for (let row = 0; row < rowCount; row += 1) {
      if (budget[row] <= 1) continue;
      const candidate = budget.slice();
      candidate[row] -= 1;
      if (sumOf(widthsFor(candidate)) <= total) {
        budget[row] -= 1;
        improved = true;
      }
    }
  }
  widths = widthsFor(budget);

  // Spread the slack in proportion; extra width never adds a line.
  const spare = total - sumOf(widths);
  const weightSum = widths.reduce((a, b) => a + b, 0) || 1;
  let given = 0;
  const result = widths.map((width, index) => {
    const share = index === widths.length - 1 ? spare - given : Math.round((spare * width) / weightSum);
    given += share;
    return width + share;
  });
  return { widths: result, lines: budget.reduce((a, b) => a + b, 0) };
}