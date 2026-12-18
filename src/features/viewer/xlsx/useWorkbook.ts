import { useEffect, useState } from "react";
import type { CellObject, WorkBook, WorkSheet } from "xlsx";

/** Rows/columns rendered in the DOM. Wider sheets are capped with a notice. */
export const MAX_RENDER_ROWS = 400;
export const MAX_RENDER_COLS = 60;
/** Bound the parser so a runaway sheet cannot exhaust memory. */
export const PARSE_ROW_LIMIT = 2000;
/** Stop trimming blank edges after this many cell probes. */
const SCAN_BUDGET = 400_000;
const DEFAULT_COL_WIDTH = 132;
const MIN_COL_WIDTH = 72;
const MAX_COL_WIDTH = 520;

export type SheetCellKind = "empty" | "text" | "number" | "date" | "boolean" | "formula";

export interface SheetCell {
  text: string;
  kind: SheetCellKind;
  align: "left" | "right" | "center";
  /** Raw formula without the leading "=", when the cell has one. */
  formula?: string;
  /** Formula with no cached result: the formula text is shown instead of a value. */
  unresolved?: boolean;
  /** Native tooltip for clipped or formula cells. */
  title?: string;
}

export interface SheetModel {
  name: string;
  index: number;
  /** True row/column span of the used range (may exceed what is rendered). */
  rows: number;
  cols: number;
  renderedRows: number;
  renderedCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
  /**
   * True when `!fullref` extends past the parsed `!ref` (rows past the parser
   * cap were not read). `rows`/`cols` still describe the full range; only the
   * parsed cells are rendered.
   */
  parseLimited: boolean;
  /** Absolute 0-based position of the first rendered row/column. */
  startRow: number;
  startCol: number;
  colWidths: number[];
  cells: SheetCell[][];
  isEmpty: boolean;
}

export type WorkbookState =
  | { kind: "loading" }
  | { kind: "ready"; sheets: SheetModel[] }
  | { kind: "error"; message: string };

type XlsxModule = typeof import("xlsx");

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string" && error.trim()) return error;
  return "Unknown error";
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function formatDate(value: Date): string {
  const day = value.getFullYear() + "-" + pad(value.getMonth() + 1) + "-" + pad(value.getDate());
  const hours = value.getHours();
  const minutes = value.getMinutes();
  if (hours || minutes || value.getSeconds()) return day + " " + pad(hours) + ":" + pad(minutes);
  return day;
}

function cellAt(sheet: WorkSheet, row: number, column: number, xlsx: XlsxModule): CellObject | undefined {
  const address = xlsx.utils.encode_cell({ r: row, c: column });
  return (sheet as unknown as Record<string, CellObject | undefined>)[address];
}

function hasContent(cell: CellObject | undefined): boolean {
  if (!cell) return false;
  if (cell.f) return true;
  // "z" cells are stubs SheetJS creates for blank/uncached positions.
  if (cell.t === "z") return false;
  if (cell.v === undefined || cell.v === null) return false;
  if (typeof cell.v === "string") return cell.v.length > 0;
  return true;
}

function toCell(cell: CellObject | undefined): SheetCell {
  if (!cell) return { text: "", kind: "empty", align: "left" };
  const formula = cell.f ? String(cell.f) : undefined;
  if (cell.t === "z" && formula) {
    // Formula with no cached result: show the formula instead of a fake value.
    return { text: "=" + formula, kind: "formula", align: "left", formula, unresolved: true, title: "=" + formula };
  }
  if (cell.t === "z") return { text: "", kind: "empty", align: "left" };
  const value = cell.v;
  let text = "";
  if (value instanceof Date) text = cell.w ?? formatDate(value);
  else if (typeof cell.w === "string" && cell.w.length > 0) text = cell.w;
  else if (value !== undefined && value !== null) text = String(value);

  if (!text && formula) {
    return {
      text: "=" + formula,
      kind: "formula",
      align: "left",
      formula,
      unresolved: true,
      title: "=" + formula,
    };
  }
  const kind: SheetCellKind = formula
    ? "formula"
    : cell.t === "n"
      ? "number"
      : cell.t === "d"
        ? "date"
        : cell.t === "b"
          ? "boolean"
          : "text";
  const align = cell.t === "n" || cell.t === "d" ? "right" : cell.t === "b" ? "center" : "left";
  return {
    text,
    kind,
    align,
    formula,
    title: formula ? "=" + formula : text.length > 24 ? text : undefined,
  };
}

function columnWidth(sheet: WorkSheet, column: number): number {
  const info = sheet["!cols"]?.[column];
  const raw = info?.wpx ?? (info?.width ? info.width * 7 + 5 : 0);
  if (!raw) return DEFAULT_COL_WIDTH;
  return Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Math.round(raw)));
}

function emptySheet(name: string, index: number): SheetModel {
  return {
    name,
    index,
    rows: 0,
    cols: 0,
    renderedRows: 0,
    renderedCols: 0,
    truncatedRows: false,
    truncatedCols: false,
    parseLimited: false,
    startRow: 0,
    startCol: 0,
    colWidths: [],
    cells: [],
    isEmpty: true,
  };
}

type SheetRange = ReturnType<XlsxModule["utils"]["decode_range"]>;

function decodeSheetRange(xlsx: XlsxModule, ref: string | undefined): SheetRange | null {
  if (!ref) return null;
  try {
    return xlsx.utils.decode_range(ref);
  } catch {
    return null;
  }
}

export function buildSheet(
  name: string,
  index: number,
  sheet: WorkSheet | undefined,
  xlsx: XlsxModule,
): SheetModel {
  if (!sheet) return emptySheet(name, index);
  // SheetJS caps parsing at PARSE_ROW_LIMIT rows and shrinks !ref to what it
  // actually read, keeping the workbook's real range in !fullref. Without
  // !fullref a long sheet looks shorter than it is, and one whose data starts
  // past the cap looks empty.
  const fullRange = decodeSheetRange(xlsx, sheet["!fullref"] ?? sheet["!ref"]);
  if (!fullRange) return emptySheet(name, index);
  const parsedRange = decodeSheetRange(xlsx, sheet["!ref"]) ?? fullRange;
  const parseLimited = fullRange.e.r > parsedRange.e.r;

  // Trim blank edges so sheets with stray formatting do not render empty bands.
  // Only parsed cells can be probed: rows past the parse cap have no cells.
  let top = Number.POSITIVE_INFINITY;
  let bottom = -1;
  let left = Number.POSITIVE_INFINITY;
  let right = -1;
  let budget = SCAN_BUDGET;
  let exhausted = false;
  for (let row = parsedRange.s.r; row <= parsedRange.e.r && !exhausted; row += 1) {
    for (let column = parsedRange.s.c; column <= parsedRange.e.c; column += 1) {
      budget -= 1;
      if (budget < 0) {
        exhausted = true;
        break;
      }
      if (!hasContent(cellAt(sheet, row, column, xlsx))) continue;
      if (row < top) top = row;
      if (row > bottom) bottom = row;
      if (column < left) left = column;
      if (column > right) right = column;
    }
  }
  if (exhausted) {
    top = parsedRange.s.r;
    bottom = parsedRange.e.r;
    left = parsedRange.s.c;
    right = parsedRange.e.c;
  }
  const hasParsedContent = bottom >= 0 && right >= 0;
  // A truncated parse can legitimately leave !ref as "A1" with no cells: the
  // declared range still proves the sheet is not empty.
  if (!hasParsedContent && !parseLimited) return emptySheet(name, index);

  // Report the whole sheet: parsed content bounds where known, and the declared
  // full range for rows/columns the parser never read.
  const startRow = hasParsedContent ? top : fullRange.s.r;
  const startCol = hasParsedContent ? left : fullRange.s.c;
  const endRow = parseLimited ? fullRange.e.r : bottom;
  const endCol = parseLimited ? Math.max(hasParsedContent ? right : fullRange.s.c, fullRange.e.c) : right;
  const rows = endRow - startRow + 1;
  const cols = endCol - startCol + 1;

  // Only parsed cells are available to render. Capping the grid at the parsed
  // span keeps unparsed rows from showing up as phantom blank rows.
  const parsedRows = hasParsedContent ? bottom - startRow + 1 : 0;
  const parsedCols = hasParsedContent ? right - startCol + 1 : 0;
  const renderedRows = Math.min(parsedRows, MAX_RENDER_ROWS);
  const renderedCols = Math.min(parsedCols, MAX_RENDER_COLS);
  const colWidths: number[] = [];
  for (let column = 0; column < renderedCols; column += 1) {
    colWidths.push(columnWidth(sheet, startCol + column));
  }
  const cells: SheetCell[][] = [];
  for (let row = 0; row < renderedRows; row += 1) {
    const line: SheetCell[] = [];
    for (let column = 0; column < renderedCols; column += 1) {
      line.push(toCell(cellAt(sheet, startRow + row, startCol + column, xlsx)));
    }
    cells.push(line);
  }

  return {
    name,
    index,
    rows,
    cols,
    renderedRows,
    renderedCols,
    truncatedRows: rows > renderedRows,
    truncatedCols: cols > renderedCols,
    startRow,
    startCol,
    colWidths,
    cells,
    isEmpty: false,
    parseLimited,
  };
}

/**
 * Parses the workbook once per file with SheetJS (lazy import) and builds
 * capped, formatted sheet models. Values come from cell.w so number formats
 * such as currency render exactly as the workbook shows them; formulas without
 * a cached result are displayed as formulas instead of being recalculated.
 */
export function useWorkbook(bytes: Uint8Array | null) {
  const [state, setState] = useState<WorkbookState>({ kind: "loading" });

  useEffect(() => {
    if (!bytes) {
      setState({ kind: "loading" });
      return;
    }
    let disposed = false;
    setState({ kind: "loading" });

    void (async () => {
      try {
        const xlsx = await import("xlsx");
        if (disposed) return;
        const workbook: WorkBook = xlsx.read(bytes, {
          type: "array",
          cellFormula: true,
          // Keep formula cells that have no cached result (openpyxl and friends
          // write these as value-less stubs); we show the formula text for them.
          sheetStubs: true,
          // Column metadata (!cols widths) is only parsed with styles enabled.
          cellStyles: true,
          cellNF: true,
          cellText: true,
          cellDates: true,
          sheetRows: PARSE_ROW_LIMIT,
        });
        if (disposed) return;
        const sheets = workbook.SheetNames.map((name, index) =>
          buildSheet(name, index, workbook.Sheets[name], xlsx),
        );
        setState({ kind: "ready", sheets });
      } catch (error) {
        if (disposed) return;
        setState({ kind: "error", message: describeError(error) });
      }
    })();

    return () => {
      disposed = true;
    };
  }, [bytes]);

  return state;
}
