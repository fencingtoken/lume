/**
 * Text measurement for the table layout. A cell becomes a list of break units
 * (a Latin word, one CJK glyph, or a run of spaces), measured once with a
 * canvas so line counts for any width are arithmetic, not a DOM layout.
 */

/** One break unit: its width and whether it is whitespace (which hangs). */
export interface TextUnits {
  units: number[];
  /** True where the unit is whitespace: it never forces a break. */
  spaces: boolean[];
}

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
/** A CJK glyph, a run of whitespace, or a run of anything else. */
const PIECES = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]|\s+|[^\s\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]+/g;

let context: CanvasRenderingContext2D | null | undefined;

/**
 * Widths already measured, per font. CJK text repeats the same glyphs and a
 * refit measures the same cells again, so most lookups never reach the canvas.
 */
const widthCache = new Map<string, Map<string, number>>();
const CACHE_LIMIT = 8000;

function cachedWidth(ctx: CanvasRenderingContext2D, font: string, piece: string): number {
  let cache = widthCache.get(font);
  if (!cache) {
    cache = new Map();
    widthCache.set(font, cache);
  }
  let width = cache.get(piece);
  if (width === undefined) {
    if (ctx.font !== font) ctx.font = font;
    width = ctx.measureText(piece).width;
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(piece, width);
  }
  return width;
}

function canvas(): CanvasRenderingContext2D | null {
  if (context === undefined) context = document.createElement("canvas").getContext("2d");
  return context;
}

/** Style of the text a run is set in. */
export interface RunStyle {
  font: string;
  /** Extra px per character (CSS letter-spacing; canvas does not apply it). */
  letterSpacing: number;
  /** white-space: nowrap / pre: the run is one unbreakable unit. */
  nowrap: boolean;
}

/**
 * Append the units of one text run to `out`. Adjacent word pieces from
 * different runs (`**bo**ld`) are glued, since the browser has no break
 * opportunity between them either.
 */
export function appendRun(out: TextUnits & { glue: boolean }, text: string, style: RunStyle): boolean {
  const ctx = canvas();
  if (!ctx) return false;
  const measure = (piece: string) => cachedWidth(ctx, style.font, piece) + style.letterSpacing * [...piece].length;
  const pieces = style.nowrap ? [text.replace(/\s+/g, " ")] : text.match(PIECES) ?? [];
  for (const piece of pieces) {
    if (!piece) continue;
    const space = !style.nowrap && !piece.trim();
    const cjk = !style.nowrap && CJK.test(piece);
    const width = measure(space ? " " : piece);
    const last = out.units.length - 1;
    if (!space && !cjk && out.glue && last >= 0) {
      out.units[last] += width;
    } else {
      out.units.push(width);
      out.spaces.push(space);
    }
    out.glue = !space && !cjk;
  }
  return true;
}

/**
 * Append a fixed-width inline box (an icon), glued to the word before it so the
 * plan never puts it alone at the start of a line.
 */
export function appendBox(out: TextUnits & { glue: boolean }, width: number) {
  const last = out.units.length - 1;
  if (out.glue && last >= 0) out.units[last] += width;
  else {
    out.units.push(width);
    out.spaces.push(false);
  }
  out.glue = true;
}

/**
 * Lines the units need in a box of `avail` px: greedy fill like the browser.
 * Whitespace hangs at the end of a line and is dropped at its start; a unit
 * wider than the box still takes one line (overflow-wrap).
 */
export function countLines(units: number[], avail: number, spaces?: boolean[]): number {
  if (units.length === 0 || avail <= 0) return 1;
  let lines = 1;
  let used = 0;
  for (let index = 0; index < units.length; index += 1) {
    const width = units[index];
    if (spaces?.[index]) {
      if (used > 0) used += width;
      continue;
    }
    if (used > 0 && used + width > avail) {
      lines += 1;
      used = width;
    } else {
      used += width;
    }
  }
  return lines;
}