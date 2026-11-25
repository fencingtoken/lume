/**
 * Column arithmetic for definition jumps. The native scanners report 1-based
 * columns in Unicode scalar values, CodeMirror positions are UTF-16 offsets,
 * and resolvers written in TypeScript may report either. These helpers keep
 * the cursor on the identifier in every case. Pure: no editor or DOM imports.
 */

const IDENT_CHAR = /[\p{L}\p{N}_$]/u;

function isIdentChar(char: string | undefined): boolean {
  return char !== undefined && IDENT_CHAR.test(char);
}

/** UTF-16 offset of a 1-based code point column, clamped to the line. */
export function codePointColumnToOffset(lineText: string, column: number): number {
  let remaining = Math.max(0, Math.floor(column) - 1);
  let offset = 0;
  for (const char of lineText) {
    if (remaining === 0) break;
    offset += char.length;
    remaining -= 1;
  }
  return offset;
}

/** 1-based code point column of a UTF-16 offset inside the line. */
export function offsetToCodePointColumn(lineText: string, offset: number): number {
  const end = Math.max(0, Math.min(lineText.length, offset));
  let column = 1;
  for (let index = 0; index < end; ) {
    const code = lineText.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    column += 1;
  }
  return column;
}

/** True when `name` occurs at `offset` as a whole identifier. */
export function wordAtOffset(lineText: string, offset: number, name: string): boolean {
  if (!name || !lineText.startsWith(name, offset)) return false;
  return !isIdentChar(lineText[offset - 1]) && !isIdentChar(lineText[offset + name.length]);
}

/** Every whole-identifier occurrence of `name` on the line. */
export function wordOffsets(lineText: string, name: string): number[] {
  const offsets: number[] = [];
  if (!name) return offsets;
  for (let index = lineText.indexOf(name); index >= 0; index = lineText.indexOf(name, index + 1)) {
    if (wordAtOffset(lineText, index, name)) offsets.push(index);
  }
  return offsets;
}

/**
 * Offset to put the cursor at for a reported column. With a known name the
 * identifier wins: the code point reading, then the UTF-16 reading, then the
 * whole-word occurrence closest to the column. Null when nothing is known.
 */
export function resolveColumnOffset(
  lineText: string,
  column: number | undefined,
  name?: string,
): number | null {
  const hasColumn = typeof column === "number" && Number.isFinite(column) && column >= 1;
  if (hasColumn) {
    const byCodePoint = codePointColumnToOffset(lineText, column);
    if (!name || wordAtOffset(lineText, byCodePoint, name)) return byCodePoint;
    const byUnit = Math.min(lineText.length, Math.floor(column) - 1);
    if (wordAtOffset(lineText, byUnit, name)) return byUnit;
  }
  const candidates = name ? wordOffsets(lineText, name) : [];
  if (candidates.length === 0) {
    return hasColumn ? codePointColumnToOffset(lineText, column) : null;
  }
  if (!hasColumn) return candidates[0];
  const wanted = codePointColumnToOffset(lineText, column);
  let best = candidates[0];
  for (const offset of candidates) {
    if (Math.abs(offset - wanted) < Math.abs(best - wanted)) best = offset;
  }
  return best;
}

/** Text of a 1-based line (CodeMirror line breaks), or "" past the end. */
export function lineTextAt(text: string, line: number): string {
  let start = 0;
  for (let current = 1; current < line; current += 1) {
    const next = text.indexOf("\n", start);
    if (next < 0) return "";
    start = next + 1;
  }
  const end = text.indexOf("\n", start);
  const raw = end < 0 ? text.slice(start) : text.slice(start, end);
  return raw.endsWith("\r") ? raw.slice(0, -1) : raw;
}

/**
 * Secondary text for a definition candidate: the path relative to the root
 * that contains it, or the last two segments for sources outside the roots.
 */
export function locationDetail(path: string, line: number, roots: readonly string[]): string {
  let best = "";
  for (const root of roots) {
    const prefix = root.endsWith("/") ? root : root + "/";
    if (path.startsWith(prefix) && prefix.length > best.length) best = prefix;
  }
  const shown = best ? path.slice(best.length) : path.split("/").slice(-2).join("/");
  return shown + ":" + line;
}
