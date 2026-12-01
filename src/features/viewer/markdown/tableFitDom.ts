import { shortestTable, type CellProfile } from "./tableShortest";
import { appendBox, appendRun, type RunStyle, type TextUnits } from "./textMetrics";

/** Tables bigger than this keep the browser layout: measuring has a cost too. */
const MAX_CELLS = 320;
const MAX_COLUMNS = 8;
/** The fitted table must be at least this much shorter to replace the browser's. */
const MIN_GAIN_PX = 4;

/** Inline icons of a fixed size: measured as one box instead of as text. */
const ICON = ".md-link-ext__icon";
/**
 * Content the text model cannot predict (images, math, forced breaks, form
 * controls): a table with any of it keeps the browser layout.
 */
const OPAQUE = "img, svg:not(" + ICON + "), video, audio, iframe, br, input, pre, .katex, .md-mermaid";

/** Every row of the table, header included, as measured break units per cell. */
export function collectRows(table: HTMLTableElement): CellProfile[][] | null {
  if (table.querySelector(OPAQUE)) return null;
  const styles = new Map<Element, RunStyle>();
  const styleOf = (element: Element): RunStyle => {
    let style = styles.get(element);
    if (!style) {
      const computed = getComputedStyle(element);
      style = {
        // Built by hand: the `font` shorthand reads back empty in Chromium.
        font: [computed.fontStyle, computed.fontWeight, computed.fontSize, computed.fontFamily].join(" "),
        letterSpacing: parseFloat(computed.letterSpacing) || 0,
        nowrap: computed.whiteSpace === "nowrap" || computed.whiteSpace === "pre",
      };
      styles.set(element, style);
    }
    return style;
  };

  const rows: CellProfile[][] = [];
  for (const row of table.rows) {
    const cells: CellProfile[] = [];
    for (const cell of row.cells) {
      // A spanning cell breaks the one-cell-per-column model.
      if (cell.colSpan > 1 || cell.rowSpan > 1) return null;
      const computed = getComputedStyle(cell);
      const padX = (parseFloat(computed.paddingLeft) || 0) + (parseFloat(computed.paddingRight) || 0);
      const text: TextUnits & { glue: boolean } = { units: [], spaces: [], glue: false };
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node instanceof Element) {
          if (!node.matches(ICON)) continue;
          const box = getComputedStyle(node);
          const width = node.getBoundingClientRect().width + (parseFloat(box.marginLeft) || 0) + (parseFloat(box.marginRight) || 0);
          appendBox(text, width);
          continue;
        }
        const value = node.nodeValue ?? "";
        if (!value || !node.parentElement || node.parentElement.closest(ICON)) continue;
        if (!appendRun(text, value, styleOf(node.parentElement))) return null;
      }
      cells.push({ units: text.units, spaces: text.spaces, padX });
    }
    rows.push(cells);
  }
  return rows.length > 0 ? rows : null;
}

function reset(table: HTMLTableElement) {
  table.querySelector(":scope > colgroup")?.remove();
  table.style.tableLayout = "";
}

interface Plan {
  table: HTMLTableElement;
  widths: number[];
  autoHeight: number;
}

/**
 * Plan one table: reads only (sizes, styles, text), so planning every table of
 * a document costs one layout, not one per table.
 */
function planTable(table: HTMLTableElement): Plan | null {
  if (table.closest('.md-viewer[data-table-wrap="false"]')) return null;
  const columnCount = table.tHead?.rows[0]?.cells.length ?? 0;
  if (columnCount === 0 || columnCount > MAX_COLUMNS) return null;
  if (columnCount * table.rows.length > MAX_CELLS) return null;
  // The space is the wrap's inner box, from its layout border box (offsetWidth):
  // a bounding rect is scaled while the viewer animates in, and clientWidth
  // also drops a scrollbar WebKit can show in auto layout (a table a fraction
  // of a pixel too tall) that is gone once the fitted rows are whole lines.
  // The table keeps its CSS width: 100%, so any rounding is spread by the engine.
  const wrap = table.parentElement;
  if (!wrap) return null;
  const box = getComputedStyle(wrap);
  const inset = ["borderLeftWidth", "borderRightWidth", "paddingLeft", "paddingRight"] as const;
  const total = Math.floor(wrap.offsetWidth - inset.reduce((sum, key) => sum + (parseFloat(box[key]) || 0), 0));
  if (total <= 0) return null;

  const rows = collectRows(table);
  if (!rows || rows.some((row) => row.length !== columnCount)) return null;

  // Floor: three body glyphs plus padding, so a short label never turns into a
  // stack of single characters. A very narrow pane shares what there is.
  const body = getComputedStyle(table.tBodies[0]?.rows[0]?.cells[0] ?? table.tHead!.rows[0].cells[0]);
  const padX = (parseFloat(body.paddingLeft) || 0) + (parseFloat(body.paddingRight) || 0);
  const floor = Math.min(Math.ceil((parseFloat(body.fontSize) || 14) * 3 + padX), Math.floor(total / columnCount));
  const layout = shortestTable(rows, total, new Array<number>(columnCount).fill(floor));
  // One line per row: every cell fits as is, and so does the browser layout.
  if (!layout || layout.lines === rows.length) return null;
  return { table, widths: layout.widths, autoHeight: table.offsetHeight };
}

function apply({ table, widths }: Plan) {
  const colgroup = document.createElement("colgroup");
  for (const width of widths) {
    const col = document.createElement("col");
    col.style.width = width + "px";
    colgroup.appendChild(col);
  }
  table.insertBefore(colgroup, table.firstChild);
  table.style.tableLayout = "fixed";
}

/** A real gain, and nothing spilling out of a cell (fixed layout never widens one). */
function accepted({ table, autoHeight }: Plan): boolean {
  if (!(table.offsetHeight < autoHeight - MIN_GAIN_PX)) return false;
  for (const cell of table.querySelectorAll("th, td")) if (cell.scrollWidth > cell.clientWidth + 1) return false;
  return true;
}

/**
 * Re-lay the wrapping tables under root so each is as short as it can be at
 * the width it has. Batched in phases (read all, write all, read all, undo the
 * rejects) so a document with many tables still costs two layouts. A table is
 * kept only when it is clearly shorter than the browser's layout and no cell
 * overflows. Returns a cleanup that restores the browser layout.
 */
export function fitTables(root: HTMLElement): () => void {
  const plans: Plan[] = [];
  for (const table of root.querySelectorAll<HTMLTableElement>("table.md-table")) {
    try {
      const plan = planTable(table);
      if (plan) plans.push(plan);
    } catch {
      // A table that cannot be measured keeps the browser layout.
    }
  }
  if (plans.length === 0) return () => {};
  plans.forEach(apply);
  const verdicts = plans.map(accepted);
  const kept = plans.filter((_, index) => verdicts[index]).map((plan) => plan.table);
  plans.forEach((plan, index) => {
    if (!verdicts[index]) reset(plan.table);
  });
  return () => kept.forEach(reset);
}