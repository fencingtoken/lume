import type { Language } from "@/types";

/**
 * Pure helpers of the Git blame gutter: date labels, age tiers, author
 * truncation and the gutter width. DOM- and IPC-free (unit tested); the
 * controller measures the actual text widths in the cell font and passes
 * them in.
 */

/** Number of colour tiers of the age bar; tier 4 is the newest commit. */
export const AGE_TIERS = 5;
/** "2026/11/13": every gutter date label has this many characters, both languages. */
export const DATE_LABEL_CHARS = 10;
/** Share of a file's lines whose author must fit before names are cut with "…". */
export const AUTHOR_COVERAGE = 0.8;
/** Columns of left breathing space after the 3px age bar (blame.css). */
export const CELL_LEFT_COLS = 0.9;
/** Columns between the author name and the line numbers (tail breathing); one
 *  step wider than the date-to-author gap, because the column edge sits there. */
export const CELL_RIGHT_COLS = 1.1;
/** Columns between the date column and the author name (the cell's gap). */
export const COLUMN_GAP_COLS = 1;
/**
 * Display columns of an author name shown before it is cut with "…": the
 * author column is never narrower than this, so a normal name reads in full and
 * only a long one is shortened (the hover card always has the full name).
 */
export const AUTHOR_MIN_COLS = 12;
/** Width of the age bar in px, left of the cell's text (blame.css). */
export const AGE_BAR_PX = 3;

const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad2 = (value: number) => String(value).padStart(2, "0");

/**
 * Gutter date of a block: a fixed numeric "2026/11/13", the same in both
 * languages, so the date column is one width for the whole file. Local time.
 */
export function formatBlameDate(timeMs: number, _nowMs: number, _language: Language): string {
  const date = new Date(timeMs);
  return date.getFullYear() + "/" + pad2(date.getMonth() + 1) + "/" + pad2(date.getDate());
}

/** Full local time for the hover card: "2026年11月3日 14:05" / "Nov 3, 2026, 14:05". */
export function formatBlameTime(timeMs: number, language: Language): string {
  const date = new Date(timeMs);
  const clock = pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  if (language === "zh") {
    return date.getFullYear() + "年" + (date.getMonth() + 1) + "月" + date.getDate() + "日 " + clock;
  }
  return EN_MONTHS[date.getMonth()] + " " + date.getDate() + ", " + date.getFullYear() + ", " + clock;
}

/** Display width in columns: CJK and other wide characters count two. */
export function displayCols(text: string): number {
  let cols = 0;
  for (const char of text) cols += isWide(char.codePointAt(0) ?? 0) ? 2 : 1;
  return cols;
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/** Cuts a name to maxCols display columns, ending in "…" when it was longer. */
export function truncateAuthor(name: string, maxCols: number): string {
  const clean = name.trim() || "?";
  if (displayCols(clean) <= maxCols) return clean;
  let out = "";
  let cols = 0;
  for (const char of clean) {
    const width = isWide(char.codePointAt(0) ?? 0) ? 2 : 1;
    if (cols + width > maxCols - 1) break;
    out += char;
    cols += width;
  }
  return out.trimEnd() + "…";
}

/**
 * Age tier (0 oldest … AGE_TIERS - 1 newest) of every commit time, by rank
 * among the distinct times of the file. Ranks spread the tiers evenly even
 * when one ancient commit would squeeze a time-linear scale.
 */
export function ageTiers(times: number[]): number[] {
  const distinct = Array.from(new Set(times)).sort((a, b) => a - b);
  if (distinct.length <= 1) return times.map(() => AGE_TIERS - 1);
  const rank = new Map(distinct.map((time, index) => [time, index]));
  const top = distinct.length - 1;
  return times.map((time) => Math.round(((rank.get(time) ?? top) / top) * (AGE_TIERS - 1)));
}

/** One value of a weighted distribution: its width and the lines it covers. */
export interface ColumnWeight {
  /** Width of the text in "ch" of the cell font (measured by the controller). */
  cols: number;
  /** Lines this value is shown on (the weight of the percentile). */
  lines: number;
}

/**
 * Quantile of a line-weighted distribution: the width that covers q of the
 * file's lines. Used for the author column: the p80 name fits, the rarer
 * longer ones are cut with "…" (CSS), so one long name no longer widens every
 * row of the file.
 */
export function weightedQuantile(values: ColumnWeight[], q: number): number {
  const sorted = values.filter((value) => value.lines > 0).sort((a, b) => a.cols - b.cols);
  if (sorted.length === 0) return 0;
  const total = sorted.reduce((sum, value) => sum + value.lines, 0);
  const target = total * Math.min(1, Math.max(0, q));
  let seen = 0;
  for (const value of sorted) {
    seen += value.lines;
    if (seen >= target) return value.cols;
  }
  return sorted[sorted.length - 1].cols;
}

/**
 * Gutter width in "ch" of the cell font: age bar, date column, one column gap,
 * the author name up to its p80, and a small tail. Status labels ("未提交",
 * "Uncommitted") take the place of the date and author, so they must fit too.
 */
export function blameWidthCh(input: {
  /** Width of the date column in "ch". */
  dateCh: number;
  /** Width of the author column in "ch" (the file's p80 author). */
  authorCh: number;
  /** Width of the widest status label in "ch". */
  statusCh?: number;
  /** Left padding + age bar in "ch"; the controller adds 3px / ch. */
  leftCh?: number;
  /** Tail padding in "ch". */
  rightCh?: number;
}): number {
  const left = input.leftCh ?? CELL_LEFT_COLS;
  const right = input.rightCh ?? CELL_RIGHT_COLS;
  const content = left + input.dateCh + COLUMN_GAP_COLS + input.authorCh + right;
  const status = left + (input.statusCh ?? 0) + right;
  return Math.max(content, status);
}

/**
 * Author column width in "ch": the p80 name, but never narrower than the
 * prefix of the longest name at AUTHOR_MIN_COLS display columns (measured by
 * the controller). Short names simply leave more air before the line numbers;
 * long ones are cut.
 */
export function authorColumnCh(p80Ch: number, prefixChs: number[]): number {
  return prefixChs.reduce((width, ch) => Math.max(width, ch), p80Ch);
}

/** A run of consecutive lines that shows as one block (1-based, inclusive). */
export interface VisualBlock {
  startLine: number;
  endLine: number;
  key: number;
}

/**
 * Groups line keys into display blocks: consecutive lines with the same key
 * (same commit, or the same uncommitted / unsaved state) become one block.
 * keys[i] belongs to line i + 1.
 */
export function visualBlocks(keys: ArrayLike<number>): VisualBlock[] {
  const blocks: VisualBlock[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const last = blocks[blocks.length - 1];
    if (last && last.key === key) last.endLine = index + 1;
    else blocks.push({ startLine: index + 1, endLine: index + 1, key });
  }
  return blocks;
}
