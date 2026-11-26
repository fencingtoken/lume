/**
 * GFM table model: parse, edit and format pipe tables as plain text.
 *
 * Pure string functions (no CodeMirror), so the table commands and the
 * rendered table widget share one parser and it can be unit tested.
 */

export type TableAlign = "left" | "center" | "right" | "none";

export interface TableModel {
  /** Header row first; the delimiter row is not included. */
  rows: string[][];
  align: TableAlign[];
}

const DELIMITER_CELL = /^\s*:?-+:?\s*$/;

/** Splits one table line into trimmed cells, honouring "\|" escapes. */
export function splitRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && text[i + 1] === "|") {
      current += "\\|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function isDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => DELIMITER_CELL.test(cell));
}

function alignOf(cell: string): TableAlign {
  const text = cell.trim();
  const left = text.startsWith(":");
  const right = text.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "none";
}

/** Parses table source lines (header, delimiter, body...). */
export function parseTable(lines: readonly string[]): TableModel | null {
  if (lines.length < 2 || !isDelimiterRow(lines[1])) return null;
  const header = splitRow(lines[0]);
  const align = splitRow(lines[1]).map(alignOf);
  const width = Math.max(header.length, align.length);
  const rows = [header, ...lines.slice(2).map(splitRow)];
  return normalize({ rows, align }, width);
}

function normalize(model: TableModel, width = columnCount(model)): TableModel {
  const rows = model.rows.map((row) => {
    const next = row.slice(0, width);
    while (next.length < width) next.push("");
    return next;
  });
  const align = model.align.slice(0, width);
  while (align.length < width) align.push("none");
  return { rows, align };
}

export function columnCount(model: TableModel): number {
  return Math.max(model.align.length, ...model.rows.map((row) => row.length), 1);
}

/** Display width in monospace columns: East Asian wide characters count 2. */
export function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20) continue;
    if (code >= 0x300 && code <= 0x36f) continue;
    width += isWide(code) ? 2 : 1;
  }
  return width;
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

function pad(text: string, width: number, align: TableAlign): { text: string; lead: number } {
  const gap = Math.max(0, width - textWidth(text));
  if (align === "right") return { text: " ".repeat(gap) + text, lead: gap };
  if (align === "center") {
    const lead = Math.floor(gap / 2);
    return { text: " ".repeat(lead) + text + " ".repeat(gap - lead), lead };
  }
  return { text: text + " ".repeat(gap), lead: 0 };
}

function delimiter(width: number, align: TableAlign): string {
  const dashes = Math.max(3, width);
  if (align === "center") return ":" + "-".repeat(Math.max(1, dashes - 2)) + ":";
  if (align === "right") return "-".repeat(dashes - 1) + ":";
  if (align === "left") return ":" + "-".repeat(dashes - 1);
  return "-".repeat(dashes);
}

export interface FormattedTable {
  text: string;
  /**
   * Offset (from the table start) of each cell's content, by model row and
   * column. The delimiter line is skipped, matching TableModel.rows.
   */
  cells: number[][];
}

/** Writes the model as an aligned pipe table. */
export function formatModel(input: TableModel): FormattedTable {
  const model = normalize(input);
  const count = columnCount(model);
  const widths: number[] = [];
  for (let c = 0; c < count; c++) {
    let width = 3;
    for (const row of model.rows) width = Math.max(width, textWidth(row[c]));
    widths.push(width);
  }
  const lines: string[] = [];
  const cells: number[][] = [];
  let offset = 0;
  const writeRow = (row: string[]) => {
    const starts: number[] = [];
    let line = "|";
    for (let c = 0; c < count; c++) {
      const padded = pad(row[c], widths[c], model.align[c]);
      line += " ";
      starts.push(offset + line.length + padded.lead);
      line += padded.text + " |";
    }
    lines.push(line);
    cells.push(starts);
    offset += line.length + 1;
  };
  writeRow(model.rows[0]);
  const delimiterLine = "| " + widths.map((w, c) => delimiter(w, model.align[c])).join(" | ") + " |";
  lines.push(delimiterLine);
  offset += delimiterLine.length + 1;
  for (const row of model.rows.slice(1)) writeRow(row);
  return { text: lines.join("\n"), cells };
}

/** Re-aligns a whole table given as source text; returns it unchanged if it is not a table. */
export function formatTableText(text: string): string {
  const model = parseTable(text.split("\n"));
  return model ? formatModel(model).text : text;
}

// Model edits (all return a new model) ---------------------------------------

export function insertRow(model: TableModel, at: number): TableModel {
  const index = Math.max(1, Math.min(model.rows.length, at));
  const rows = model.rows.slice();
  rows.splice(index, 0, new Array<string>(columnCount(model)).fill(""));
  return { rows, align: model.align.slice() };
}

export function removeRow(model: TableModel, row: number): TableModel {
  if (row <= 0 || row >= model.rows.length) return model;
  const rows = model.rows.slice();
  rows.splice(row, 1);
  return { rows, align: model.align.slice() };
}

export function insertColumn(model: TableModel, at: number): TableModel {
  const index = Math.max(0, Math.min(columnCount(model), at));
  const rows = model.rows.map((row) => {
    const next = row.slice();
    next.splice(index, 0, "");
    return next;
  });
  const align = model.align.slice();
  align.splice(index, 0, "none");
  return { rows, align };
}

export function removeColumn(model: TableModel, col: number): TableModel {
  if (columnCount(model) <= 1) return model;
  const rows = model.rows.map((row) => row.filter((_, c) => c !== col));
  return { rows, align: model.align.filter((_, c) => c !== col) };
}

function swap<T>(list: readonly T[], a: number, b: number): T[] {
  const next = list.slice();
  const held = next[a];
  next[a] = next[b];
  next[b] = held;
  return next;
}

/** Swaps body rows; the header row (0) never moves. */
export function swapRows(model: TableModel, a: number, b: number): TableModel {
  if (a < 1 || b < 1 || a >= model.rows.length || b >= model.rows.length) return model;
  return { rows: swap(model.rows, a, b), align: model.align.slice() };
}

export function swapColumns(model: TableModel, a: number, b: number): TableModel {
  const count = columnCount(model);
  if (a < 0 || b < 0 || a >= count || b >= count) return model;
  return { rows: model.rows.map((row) => swap(row, a, b)), align: swap(model.align, a, b) };
}

export function withAlignment(model: TableModel, col: number, align: TableAlign): TableModel {
  if (col < 0 || col >= model.align.length) return model;
  const next = model.align.slice();
  next[col] = align;
  return { rows: model.rows.map((row) => row.slice()), align: next };
}

/**
 * Column index of a character offset inside one table line: the number of
 * unescaped pipes before it, minus a leading pipe.
 */
export function columnAt(line: string, offset: number): number {
  const leading = line.trimStart().startsWith("|");
  let pipes = 0;
  for (let i = 0; i < Math.min(offset, line.length); i++) {
    if (line[i] === "\\") {
      i++;
      continue;
    }
    if (line[i] === "|") pipes++;
  }
  return Math.max(0, leading ? pipes - 1 : pipes);
}

/** Offset of the first non-space character of column col in a table line. */
export function cellOffset(line: string, col: number): number {
  const leading = line.trimStart().startsWith("|");
  let target = leading ? col + 1 : col;
  let i = 0;
  if (target > 0) {
    for (; i < line.length; i++) {
      if (line[i] === "\\") {
        i++;
        continue;
      }
      if (line[i] === "|" && --target === 0) {
        i++;
        break;
      }
    }
  }
  while (i < line.length && line[i] === " ") i++;
  return Math.min(i, line.length);
}
