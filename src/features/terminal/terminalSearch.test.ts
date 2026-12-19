import { test } from "node:test";
import assert from "node:assert/strict";
import type { Terminal as XTerm } from "@xterm/xterm";
import { revealTerminalMatch, searchTerminalBuffer, selectTerminalMatch } from "./terminalSearch";

interface Cell {
  chars: string;
  width: number;
}

const ascii = (text: string): Cell[] => Array.from(text, (char) => ({ chars: char, width: 1 }));

function fakeTerm(lines: Cell[][], rows = 10) {
  let viewportY = Math.max(0, lines.length - rows);
  const selected: Array<[number, number, number]> = [];
  const scrolls: number[] = [];
  const buffer = {
    get length() {
      return lines.length;
    },
    getLine(index: number) {
      const cells = lines[index];
      if (!cells) return undefined;
      return {
        length: cells.length,
        getCell: (x: number) => {
          const cell = cells[x];
          return cell ? { getChars: () => cell.chars, getWidth: () => cell.width } : undefined;
        },
        translateToString: (trimRight?: boolean) => {
          const text = cells.map((cell) => cell.chars).join("");
          return trimRight ? text.trimEnd() : text;
        },
      };
    },
    get viewportY() {
      return viewportY;
    },
  };
  const term = {
    rows,
    buffer: { active: buffer },
    select(col: number, row: number, length: number) {
      selected.push([col, row, length]);
    },
    scrollLines(delta: number) {
      scrolls.push(delta);
      viewportY = Math.max(0, Math.min(Math.max(0, lines.length - rows), viewportY + delta));
    },
  } as unknown as XTerm;
  return { term, selected, scrolls };
}

const options = { caseSensitive: false, wholeWord: false, regexp: false };

test("searchTerminalBuffer finds rows across the buffer and maps cell columns", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ascii("row " + (i + 1) + " alpha"));
  lines[30] = ascii("  error here");
  const { term } = fakeTerm(lines);
  const result = searchTerminalBuffer(term, "error", options);
  assert.equal(result.invalid, false);
  assert.deepEqual(result.matches, [{ row: 30, col: 2, length: 5 }]);
});

test("searchTerminalBuffer maps columns after wide characters to cells, not code units", () => {
  const lines = [
    [
      { chars: "中", width: 2 },
      { chars: "", width: 0 },
      { chars: "文", width: 2 },
      { chars: "", width: 0 },
      { chars: " ", width: 1 },
      ...ascii("error"),
    ],
  ];
  const { term } = fakeTerm(lines);
  const result = searchTerminalBuffer(term, "error", options);
  assert.deepEqual(result.matches, [{ row: 0, col: 5, length: 5 }]);
});

test("searchTerminalBuffer reports an invalid regular expression without matches", () => {
  const { term } = fakeTerm([ascii("anything")]);
  const result = searchTerminalBuffer(term, "[", { ...options, regexp: true });
  assert.equal(result.invalid, true);
  assert.deepEqual(result.matches, []);
});

test("revealTerminalMatch selects the match and scrolls it toward the middle", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ascii("row " + (i + 1)));
  const { term, selected, scrolls } = fakeTerm(lines);
  revealTerminalMatch(term, { row: 50, col: 4, length: 5 });
  assert.deepEqual(selected, [[4, 50, 5]]);
  // viewport starts at 90; centering row 50 means viewport 45.
  assert.deepEqual(scrolls, [-45]);
  assert.equal(term.buffer.active.viewportY, 45);
});

test("revealTerminalMatch leaves the viewport alone when the match is already centered", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ascii("row " + (i + 1)));
  const { term, selected, scrolls } = fakeTerm(lines);
  // viewport 90 shows rows 90..99; row 95 is already its middle.
  revealTerminalMatch(term, { row: 95, col: 0, length: 3 });
  assert.deepEqual(selected, [[0, 95, 3]]);
  assert.deepEqual(scrolls, []);
});

test("selectTerminalMatch only highlights a match (no scroll)", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ascii("row " + (i + 1)));
  const { term, selected, scrolls } = fakeTerm(lines);
  const before = term.buffer.active.viewportY;
  selectTerminalMatch(term, { row: 5, col: 0, length: 3 });
  assert.deepEqual(selected, [[0, 5, 3]]);
  assert.deepEqual(scrolls, []);
  assert.equal(term.buffer.active.viewportY, before);
});
