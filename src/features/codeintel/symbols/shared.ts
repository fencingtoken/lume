import type { CodeSymbol, CodeSymbolKind } from "./types";

// Shared by the Go and Python outline parsers.

export function extOf(path: string): string {
  return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
}

// Long signatures would otherwise turn the hover title into a paragraph.
const DETAIL_MAX = 120;

const UNICODE_IDENT_START = /^[\p{L}_]$/u;
const UNICODE_IDENT_PART = /^[\p{L}\p{Nd}_]$/u;

/** UTF-16 length of the identifier character at `index`, or 0. */
export function identCharLength(text: string, index: number, first: boolean): number {
  const code = text.charCodeAt(index);
  if (code < 0x80) {
    if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95) return 1;
    return !first && code >= 48 && code <= 57 ? 1 : 0;
  }
  const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
  return (first ? UNICODE_IDENT_START : UNICODE_IDENT_PART).test(char) ? char.length : 0;
}

export function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Scanner output as parallel arrays: files can be large and the outline reruns on edits. */
export interface TokenArrays {
  count: number;
  kind: Uint8Array;
  start: Uint32Array;
  end: Uint32Array;
}

export function newTokenArrays(textLength: number): TokenArrays {
  const capacity = Math.max(256, textLength >> 2);
  return {
    count: 0,
    kind: new Uint8Array(capacity),
    start: new Uint32Array(capacity),
    end: new Uint32Array(capacity),
  };
}

export function pushToken(tokens: TokenArrays, kind: number, from: number, to: number): void {
  if (tokens.count === tokens.kind.length) {
    const capacity = tokens.kind.length * 2;
    const kinds = new Uint8Array(capacity);
    const starts = new Uint32Array(capacity);
    const ends = new Uint32Array(capacity);
    kinds.set(tokens.kind);
    starts.set(tokens.start);
    ends.set(tokens.end);
    tokens.kind = kinds;
    tokens.start = starts;
    tokens.end = ends;
  }
  tokens.kind[tokens.count] = kind;
  tokens.start[tokens.count] = from;
  tokens.end[tokens.count] = to;
  tokens.count += 1;
}

export interface TokenSpans {
  start: ArrayLike<number>;
  end: ArrayLike<number>;
}

/**
 * Tokens [from, to) as one line of code. Source spacing is kept, except that
 * a list split over lines prints as it would on one line: no space inside
 * brackets or before commas, and no trailing comma. `piece` returns a token's
 * text and the last token it covers, or "" to drop the token.
 */
export function joinTokens(
  spans: TokenSpans,
  from: number,
  to: number,
  piece: (index: number) => [string, number],
): string {
  let out = "";
  let previous = -1;
  let previousText = "";
  for (let index = from; index < to; index += 1) {
    const [text, last] = piece(index);
    if (!text) continue;
    const closes = text === ")" || text === "]";
    if (previous >= 0 && spans.start[index] > spans.end[previous]) {
      const opens = previousText === "(" || previousText === "[";
      if (!opens && !closes && text !== ",") out += " ";
    }
    if (closes && out.endsWith(",")) out = out.slice(0, -1);
    out += text;
    previous = last;
    previousText = text;
    index = last;
  }
  return capDetail(out);
}

export function capDetail(text: string): string {
  return text.length > DETAIL_MAX ? text.slice(0, DETAIL_MAX - 1) + "…" : text;
}

/** Builds symbols from name offsets with 1-based positions and unique ids. */
export function symbolCollector(text: string) {
  const symbols: CodeSymbol[] = [];
  const ids = new Set<string>();
  const lineStarts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lineStarts.push(at + 1);
  const add = (name: string, offset: number, kind: CodeSymbolKind, depth: number, detail?: string) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    const line = low + 1;
    const column = offset - lineStarts[low] + 1;
    let id = kind + ":" + name + ":" + line;
    if (ids.has(id)) id += ":" + column;
    ids.add(id);
    const symbol: CodeSymbol = { id, name, kind, line, column, depth };
    if (detail) symbol.detail = detail;
    symbols.push(symbol);
  };
  return { symbols, add };
}
