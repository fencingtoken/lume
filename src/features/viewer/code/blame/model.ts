import type { Language } from "@/types";

/**
 * Pure helpers of the Git blame gutter: date labels, age tiers, author
 * truncation and the fixed gutter width. DOM- and IPC-free (unit tested).
 */

/** Number of colour tiers of the age bar; tier 4 is the newest commit. */
export const AGE_TIERS = 5;
/** Display columns kept for an author name; longer names end in "…" (CSS). */
export const AUTHOR_MAX_COLS = 14;
/** Columns of the cell padding and age bar (see .cm-blame-cell in blame.css). */
export const CELL_PADDING_COLS = 3;

const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Short date of a block: day and month within the current year ("11月3日",
 * "Nov 3"), month and year before it ("2023年5月", "May 2023"). Local time.
 */
export function formatBlameDate(timeMs: number, nowMs: number, language: Language): string {
  const date = new Date(timeMs);
  const now = new Date(nowMs);
  const month = date.getMonth();
  if (date.getFullYear() === now.getFullYear()) {
    return language === "zh" ? month + 1 + "月" + date.getDate() + "日" : EN_MONTHS[month] + " " + date.getDate();
  }
  return language === "zh" ? date.getFullYear() + "年" + (month + 1) + "月" : EN_MONTHS[month] + " " + date.getFullYear();
}

const pad2 = (value: number) => String(value).padStart(2, "0");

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
export function truncateAuthor(name: string, maxCols = AUTHOR_MAX_COLS): string {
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

/** Width in "ch" of the date column: the widest date label of the file. */
export function dateColumnCh(dates: string[]): number {
  return dates.reduce((max, date) => Math.max(max, displayCols(date)), 4);
}

/**
 * Gutter width in "ch": padding, the date column, a gap and the widest author
 * name up to AUTHOR_MAX_COLS (longer names are cut with "…" by CSS). Status
 * labels ("未提交", "Uncommitted") must fit in the same width.
 */
export function blameWidthCh(dates: string[], authors: string[], statusLabels: string[]): number {
  let authorCols = 4;
  for (const author of authors) authorCols = Math.max(authorCols, displayCols(author.trim()));
  const content = dateColumnCh(dates) + 1 + Math.min(AUTHOR_MAX_COLS, authorCols);
  const status = statusLabels.reduce((max, label) => Math.max(max, displayCols(label)), 0);
  return Math.max(content, status) + CELL_PADDING_COLS;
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
