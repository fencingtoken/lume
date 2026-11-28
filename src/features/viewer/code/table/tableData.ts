export type TabularFlavor = "csv" | "tsv" | "jsonl";

export function tabularFlavorForPath(path: string): TabularFlavor | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".tsv")) return "tsv";
  if (lower.endsWith(".jsonl") || lower.endsWith(".ndjson")) return "jsonl";
  return null;
}

export interface TabularCell {
  text: string;
  numeric: boolean;
}

export interface TabularRow {
  /** 1-based source line in the file. */
  sourceLine: number;
  cells: TabularCell[];
}

export interface TabularModel {
  flavor: TabularFlavor;
  headers: string[];
  colWidths: number[];
  rows: TabularRow[];
  totalRows: number;
  capped: boolean;
}

/**
 * Rows kept for the table view. The view is virtualized, so the cap bounds
 * the synchronous parse and the model's memory, not the DOM. 20k rows keep a
 * 2 MB file (the full-read limit) parsing in about two frames even when its
 * rows are tiny, and a 2 MB file with rows over ~105 bytes loads whole.
 */
export const TABULAR_ROW_CAP = 20_000;
const TABULAR_COL_CAP = 64;

function isNumericText(value: string): boolean {
  // Most text cells fail on their first character; skip the trim and regexp.
  let first = 0;
  while (first < value.length && value.charCodeAt(first) <= 32) first += 1;
  const code = value.charCodeAt(first);
  if (!((code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46)) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?%?$/.test(trimmed);
}

const QUOTE = 34;
const LF = 10;
const CR = 13;

/**
 * RFC 4180 streaming parser tracking 1-based starting line of every record.
 * Fields are copied out of `text` in runs (one slice per run of plain
 * characters) instead of one string append per character. Records past the
 * row cap are only counted, so their fields are never copied: the parser
 * then only needs to know whether a field is empty. The accepted syntax is
 * unchanged.
 */
function parseDelimited(text: string, delimiter: string): { records: { line: number; values: string[] }[]; total: number } {
  const records: { line: number; values: string[] }[] = [];
  const delim = delimiter.charCodeAt(0);
  let row: string[] = [];
  let field = "";
  // Start of the run of field characters not yet copied into `field`, or -1.
  let run = -1;
  let inQuotes = false;
  let line = 1;
  let rowStartLine = 1;
  let total = 0;

  // False once the cap is reached: fields become "" or a placeholder.
  let keep = true;
  const flush = (end: number) => {
    if (run >= 0) {
      field = keep ? field + text.slice(run, end) : "-";
      run = -1;
    }
  };

  const pushRecord = () => {
    if (row.length === 1 && row[0] === "" && field === "") return;
    row.push(field);
    field = "";
    total += 1;
    if (keep) {
      // A copy, not `row` itself: a grown array keeps spare capacity, which
      // costs memory (and GC time) per record.
      records.push({ line: rowStartLine, values: row.slice(0, TABULAR_COL_CAP) });
      keep = records.length < TABULAR_ROW_CAP + 1;
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (inQuotes) {
      if (ch === QUOTE) {
        flush(i);
        if (text.charCodeAt(i + 1) === QUOTE) {
          // Escaped quote: the second one starts the next run.
          run = i + 1;
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === LF) line += 1;
        if (run < 0) run = i;
      }
      continue;
    }
    if (ch === QUOTE && run < 0 && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delim) {
      flush(i);
      row.push(field);
      field = "";
      continue;
    }
    if (ch === CR) {
      flush(i);
      continue;
    }
    if (ch === LF) {
      flush(i);
      pushRecord();
      line += 1;
      rowStartLine = line;
      continue;
    }
    if (run < 0) run = i;
  }
  flush(text.length);
  if (field.length > 0 || row.length > 0) {
    pushRecord();
  }
  return { records, total };
}

function formatJsonlCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseJsonLines(text: string): TabularModel {
  const lines = text.split(/\r?\n/);
  const objects: { line: number; obj: Record<string, unknown> }[] = [];
  const headerSet = new Set<string>();
  let totalRows = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx]!.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      totalRows += 1;
      if (objects.length >= TABULAR_ROW_CAP) continue;
      const obj =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { value: parsed };
      for (const key of Object.keys(obj)) {
        if (headerSet.size < TABULAR_COL_CAP) headerSet.add(key);
      }
      objects.push({ line: idx + 1, obj });
    } catch {
      // Skip malformed line without failing the whole preview.
    }
  }

  const headers = Array.from(headerSet);
  const rows: TabularRow[] = objects.map(({ line, obj }) => ({
    sourceLine: line,
    cells: headers.map((key) => {
      const cellText = formatJsonlCell(obj[key]);
      return { text: cellText, numeric: typeof obj[key] === "number" };
    }),
  }));

  return {
    flavor: "jsonl",
    headers,
    colWidths: computeColumnWidths(headers, rows),
    rows,
    totalRows,
    capped: totalRows > rows.length,
  };
}

function computeColumnWidths(headers: string[], rows: TabularRow[]): number[] {
  const sampleCount = Math.min(rows.length, 80);
  return headers.map((header, colIdx) => {
    let maxChars = Math.max(4, header.length + 2);
    for (let r = 0; r < sampleCount; r += 1) {
      const cell = rows[r]?.cells[colIdx]?.text ?? "";
      const firstLine = cell.includes("\n") ? cell.slice(0, cell.indexOf("\n")) : cell;
      maxChars = Math.max(maxChars, Math.min(48, firstLine.length));
    }
    return Math.min(380, Math.max(78, maxChars * 8 + 24));
  });
}

export function parseTabularText(text: string, flavor: TabularFlavor): TabularModel {
  if (flavor === "jsonl") return parseJsonLines(text);
  const delimiter = flavor === "tsv" ? "\t" : ",";
  const { records, total } = parseDelimited(text, delimiter);
  if (records.length === 0) {
    return { flavor, headers: [], colWidths: [], rows: [], totalRows: 0, capped: false };
  }
  const maxCols = records.reduce((m, rec) => Math.max(m, rec.values.length), 0);
  const first = records[0]!;
  const headers = Array.from({ length: maxCols }, (_, idx) => {
    const raw = first.values[idx]?.trim() ?? "";
    return raw || "Col " + (idx + 1);
  });
  const dataRecords = records.slice(1, TABULAR_ROW_CAP + 1);
  const rows: TabularRow[] = dataRecords.map((rec) => ({
    sourceLine: rec.line,
    cells: headers.map((_, idx) => {
      const val = rec.values[idx] ?? "";
      return { text: val, numeric: isNumericText(val) };
    }),
  }));
  const totalDataRows = Math.max(0, total - 1);
  return {
    flavor,
    headers,
    colWidths: computeColumnWidths(headers, rows),
    rows,
    totalRows: totalDataRows,
    capped: totalDataRows > rows.length,
  };
}
