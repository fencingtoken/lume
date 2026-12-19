import type { Terminal as XTerm } from "@xterm/xterm";
import { findTextMatches, type FindMatcherOptions } from "@/features/viewer/shared/domFind";
import { stringIndexToCellColumn } from "./terminalLinks";

export interface TerminalMatch {
  row: number;
  col: number;
  length: number;
}

const TERMINAL_MATCH_CAP = 1000;

export function searchTerminalBuffer(
  term: XTerm,
  query: string,
  options: FindMatcherOptions,
): { matches: TerminalMatch[]; capped: boolean; invalid: boolean } {
  if (!query) return { matches: [], capped: false, invalid: false };
  const buffer = term.buffer.active;
  const matches: TerminalMatch[] = [];
  let capped = false;

  for (let row = 0; row < buffer.length; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (!text) continue;
    const res = findTextMatches(text, query, options, TERMINAL_MATCH_CAP - matches.length);
    if (res.invalid) return { matches: [], capped: false, invalid: true };
    for (const span of res.matches) {
      const startCol1 = stringIndexToCellColumn(line, span.start);
      const endCol1 = stringIndexToCellColumn(line, span.end);
      matches.push({
        row,
        col: Math.max(0, startCol1 - 1),
        length: Math.max(1, endCol1 - startCol1),
      });
    }
    if (res.capped || matches.length >= TERMINAL_MATCH_CAP) {
      capped = true;
      break;
    }
  }
  return { matches, capped, invalid: false };
}

export function selectTerminalMatch(term: XTerm, match: TerminalMatch): void {
  term.select(match.col, match.row, match.length);
}

export function revealTerminalMatch(term: XTerm, match: TerminalMatch): void {
  selectTerminalMatch(term, match);
  const buffer = term.buffer.active;
  const targetViewportY = Math.max(0, match.row - Math.floor(term.rows / 2));
  const delta = targetViewportY - buffer.viewportY;
  if (delta !== 0) term.scrollLines(delta);
}
