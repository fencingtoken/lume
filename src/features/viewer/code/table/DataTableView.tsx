import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Table2 } from "lucide-react";
import { useT } from "@/i18n";
import { EmptyState } from "@/ui/EmptyState";
import { FloatingFindCard, type FindQueryOptions } from "@/ui/FloatingFindCard";
import { LineIcon } from "@/ui/icon";
import { UI_TEXT_SIZE_EVENT } from "@/lib/uiTextSize";
import { rowWindow, scrollWindow, type RowWindow } from "@/features/explorer/virtualRows";
import { clearDomHighlights, paintDomHighlights, scrollRangeIntoScroller } from "@/features/viewer/shared/domFind";
import { useViewerFindTrigger } from "@/features/viewer/shared/useViewerFindTrigger";
import type { TabularModel, TabularRow } from "./tableData";
import { HEADER_ROW, buildTableFindIndex, findTableMatches, revealRowTop, type TableMatch } from "./tableFind";
import "./table.css";

interface DataTableViewProps {
  model: TabularModel;
  onJumpToLine: (line: number) => void;
}

/** Width of the sticky row-number column, in px (matches table.css). */
const GUTTER_WIDTH = 48;
/** Row pitch before the first row is measured (table.css --code-table-row-h). */
const FALLBACK_ROW_HEIGHT = 28;

// One collator for every comparison: String.prototype.localeCompare with
// options builds a collator per call, which made sorting 100k rows take
// seconds (measured ~15 s vs ~1.1 s in Node).
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareRows(a: TabularRow, b: TabularRow, col: number, dir: "asc" | "desc"): number {
  const ca = a.cells[col];
  const cb = b.cells[col];
  const ta = ca?.text ?? "";
  const tb = cb?.text ?? "";
  let cmp = 0;
  if (ca?.numeric && cb?.numeric) {
    const na = Number.parseFloat(ta.replace(/%$/, ""));
    const nb = Number.parseFloat(tb.replace(/%$/, ""));
    cmp = na - nb;
  } else {
    cmp = collator.compare(ta, tb);
  }
  return dir === "asc" ? cmp : -cmp;
}

interface TableRowProps {
  row: TabularRow;
  index: number;
  onJump: (line: number) => void;
}

/**
 * Memoized so a window move renders only the rows that enter it; the rows
 * that stay keep their element trees.
 */
const TableRow = memo(function TableRow({ row, index, onJump }: TableRowProps) {
  const t = useT();
  return (
    <tr
      data-row={index}
      className={index % 2 === 1 ? "is-alt" : undefined}
      onDoubleClick={() => onJump(row.sourceLine)}
      title={t("code.table.jumpRow", { n: row.sourceLine })}
    >
      <th scope="row" className="code-table-rownum" onClick={() => onJump(row.sourceLine)}>
        {row.sourceLine}
      </th>
      {row.cells.map((cell, colIndex) => (
        <td
          key={colIndex}
          className={clsx("code-table-cell", cell.numeric && "is-numeric")}
          title={cell.text.length > 36 ? cell.text : undefined}
        >
          {cell.text}
        </td>
      ))}
    </tr>
  );
});

function SpacerRow({ height, span }: { height: number; span: number }) {
  if (height <= 0) return null;
  return (
    <tr className="code-table-spacer" aria-hidden="true">
      <td colSpan={span} style={{ height }} />
    </tr>
  );
}

interface Viewport {
  scrollTop: number;
  height: number;
  /** Height of the sticky header row; data row i starts at head + i * pitch. */
  head: number;
}

const NO_MATCHES = { matches: [] as TableMatch[], capped: false, invalid: false };

/** Text node of the cell a match points at, when that cell is mounted. */
function matchTextNode(table: HTMLTableElement, match: TableMatch): Text | null {
  let host: Element | null | undefined;
  if (match.row === HEADER_ROW) {
    host = table.tHead?.querySelectorAll(".code-table-grid__head-text")[match.col];
  } else {
    const tr = table.tBodies[0]?.querySelector('tr[data-row="' + match.row + '"]');
    host = tr?.children[match.col + 1];
  }
  const node = host?.firstChild;
  return node && node.nodeType === Node.TEXT_NODE ? (node as Text) : null;
}

export const DataTableView = memo(function DataTableView({ model, onJumpToLine }: DataTableViewProps) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  const hasTable = model.headers.length > 0;

  const visibleRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    let list = needle
      ? model.rows.filter((row) => row.cells.some((c) => c.text.toLowerCase().includes(needle)))
      : model.rows;
    if (sort) {
      list = list.slice().sort((a, b) => compareRows(a, b, sort.col, sort.dir));
    }
    return list;
  }, [model.rows, filter, sort]);
  const count = visibleRows.length;

  // The parent passes a new arrow every render; rows keep one stable callback.
  const jumpRef = useRef(onJumpToLine);
  jumpRef.current = onJumpToLine;
  const onJump = useCallback((line: number) => jumpRef.current(line), []);

  /* Row window (geometry: src/features/explorer/virtualRows.ts) */
  const [pitch, setPitch] = useState(FALLBACK_ROW_HEIGHT);
  const pitchRef = useRef(pitch);
  pitchRef.current = pitch;
  const countRef = useRef(count);
  countRef.current = count;
  const [win, setWin] = useState<RowWindow>(() => ({ start: 0, end: 64 }));
  const winRef = useRef(win);
  winRef.current = win;
  const viewRef = useRef<Viewport>({ scrollTop: 0, height: 0, head: FALLBACK_ROW_HEIGHT });

  const moveWindow = useCallback((delta: number, sync: boolean) => {
    const view = viewRef.current;
    const next = scrollWindow(
      winRef.current,
      Math.max(0, view.scrollTop - view.head),
      view.height - view.head,
      pitchRef.current,
      delta,
      countRef.current,
    );
    if (!next) return;
    winRef.current = next.window;
    // Rows on screen are missing: commit inside this scroll event so the
    // frame never shows the empty spacer.
    if (sync && next.urgent) flushSync(() => setWin(next.window));
    else setWin(next.window);
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const measure = () => {
      const view = viewRef.current;
      view.height = scroller.clientHeight;
      view.scrollTop = scroller.scrollTop;
      const table = tableRef.current;
      const head = table?.tHead?.getBoundingClientRect().height;
      if (head) view.head = head;
      // A mounted data row is the truth (text size, zoom); the custom property
      // covers the first frame of a table with no rows yet.
      const firstRow = table?.tBodies[0]?.querySelector("tr[data-row]")?.getBoundingClientRect().height;
      const declared = Number.parseFloat(getComputedStyle(scroller).getPropertyValue("--code-table-row-h"));
      const next = firstRow || (Number.isFinite(declared) && declared > 0 ? declared : FALLBACK_ROW_HEIGHT);
      if (Math.abs(next - pitchRef.current) > 0.01) {
        pitchRef.current = next;
        setPitch(next);
      }
    };
    const onScroll = () => {
      const top = scroller.scrollTop;
      const delta = top - viewRef.current.scrollTop;
      viewRef.current.scrollTop = top;
      moveWindow(delta, true);
    };
    const resize = new ResizeObserver(() => {
      measure();
      moveWindow(0, false);
    });
    resize.observe(scroller);
    const onTextSize = () => {
      measure();
      moveWindow(0, false);
    };
    measure();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener(UI_TEXT_SIZE_EVENT, onTextSize);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener(UI_TEXT_SIZE_EVENT, onTextSize);
      resize.disconnect();
    };
  }, [moveWindow, hasTable]);

  // Filter or sort replaced the list: the browser may have clamped scrollTop
  // to the shorter table, so recompute the window from where the view is now
  // instead of waiting for the scroll event (one frame of blank spacer).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const view = viewRef.current;
    view.scrollTop = scroller.scrollTop;
    if (view.height <= 0) return;
    const next = rowWindow(Math.max(0, view.scrollTop - view.head), view.height - view.head, pitchRef.current);
    if (next.start !== winRef.current.start || next.end !== winRef.current.end) {
      winRef.current = next;
      setWin(next);
    }
  }, [visibleRows, pitch]);

  /* Find: matches come from the model, highlights only from mounted rows */
  const [findOpen, setFindOpen] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const [query, setQueryState] = useState("");
  const [findOptions, setFindOptionsState] = useState<FindQueryOptions>({
    caseSensitive: false,
    wholeWord: false,
    regexp: false,
  });
  const [matchIndex, setMatchIndex] = useState(0);
  const owner = useMemo(() => Symbol("table-find"), []);
  const revealPendingRef = useRef(false);

  const findIndex = useMemo(
    () => (findOpen && query && hasTable ? buildTableFindIndex(model.headers, visibleRows) : null),
    // Rebuilt for a new query only when it goes from empty to non-empty.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [findOpen, query !== "", hasTable, model.headers, visibleRows],
  );
  const found = useMemo(
    () => (findIndex ? findTableMatches(findIndex, query, findOptions) : NO_MATCHES),
    [findIndex, query, findOptions],
  );
  const total = found.matches.length;
  const current = total > 0 ? Math.min(matchIndex, total - 1) : 0;

  const openFind = useCallback(() => {
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    const anchor = selection?.anchorNode;
    if (text && !text.includes("\n") && text.length <= 160 && anchor && tableRef.current?.contains(anchor)) {
      setMatchIndex(0);
      setQueryState(text);
    }
    setFindOpen(true);
    setFocusToken((value) => value + 1);
  }, []);
  const closeFind = useCallback(() => {
    setFindOpen(false);
    clearDomHighlights(owner);
  }, [owner]);
  useViewerFindTrigger(rootRef, openFind, hasTable);
  useLayoutEffect(() => () => clearDomHighlights(owner), [owner]);

  // Bring the current match's row into the window and the viewport. Runs for
  // a new query, option, match step or re-sorted list, never for a plain
  // scroll, so reading around a match does not snap back to it.
  useLayoutEffect(() => {
    if (!findOpen) return;
    const match = found.matches[current];
    revealPendingRef.current = Boolean(match);
    const scroller = scrollerRef.current;
    if (!match || match.row === HEADER_ROW || !scroller) return;
    const view = viewRef.current;
    view.scrollTop = scroller.scrollTop;
    view.height = scroller.clientHeight;
    const target = revealRowTop(match.row, pitchRef.current, view.head, view.scrollTop, view.height);
    if (target === null) return;
    const next = rowWindow(Math.max(0, target - view.head), view.height - view.head, pitchRef.current);
    winRef.current = next;
    setWin(next);
    view.scrollTop = target;
    scroller.scrollTop = target;
  }, [findOpen, found, current]);

  // Paint the matches whose cells are mounted; repainted whenever the window
  // moves, since unmounted rows took their text nodes (and ranges) with them.
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (!findOpen || !table) return;
    const end = Math.min(win.end, count);
    const start = Math.min(win.start, end);
    const ranges: Range[] = [];
    let active = -1;
    found.matches.forEach((match, idx) => {
      if (match.row !== HEADER_ROW && (match.row < start || match.row >= end)) return;
      const node = matchTextNode(table, match);
      if (!node || match.end > (node.nodeValue ?? "").length) return;
      const range = document.createRange();
      range.setStart(node, match.start);
      range.setEnd(node, match.end);
      if (idx === current) active = ranges.length;
      ranges.push(range);
    });
    paintDomHighlights(owner, ranges, active);
    if (revealPendingRef.current && active >= 0) {
      revealPendingRef.current = false;
      // The row is already in view; this settles the column (and any
      // sub-row offset) with the same rule the other find surfaces use.
      scrollRangeIntoScroller(ranges[active]!, scrollerRef.current);
    }
  }, [findOpen, found, current, win, count, owner]);

  if (!hasTable) {
    return (
      <div ref={rootRef} className="code-table-view">
        <EmptyState icon={Table2} title={t("code.table.empty")} />
      </div>
    );
  }

  const toggleSort = (col: number) => {
    setSort((prev) => {
      if (!prev || prev.col !== col) return { col, dir: "asc" };
      if (prev.dir === "asc") return { col, dir: "desc" };
      return null;
    });
  };

  const end = Math.min(win.end, count);
  const start = Math.min(win.start, end);
  const span = model.headers.length + 1;
  const tableWidth = GUTTER_WIDTH + model.colWidths.reduce((sum, w) => sum + w, 0);
  const rows: ReactNode[] = [];
  for (let index = start; index < end; index += 1) {
    const row = visibleRows[index]!;
    rows.push(<TableRow key={row.sourceLine + ":" + index} row={row} index={index} onJump={onJump} />);
  }

  return (
    <div ref={rootRef} className="code-table-view" data-tabular-view={model.flavor} style={{ position: "relative" }}>
      <div className="code-table-view__bar">
        <span className="code-table-view__badge">{model.flavor}</span>
        <span className="code-table-view__meta">
          {model.capped
            ? t("code.table.capped", { shown: model.rows.length, total: model.totalRows })
            : t("code.table.rows", { n: model.totalRows })}{" "}
          · {t("code.table.cols", { n: model.headers.length })}
        </span>
        <input
          type="text"
          className="code-table-view__filter"
          value={filter}
          placeholder={t("code.table.filter")}
          aria-label={t("code.table.filter")}
          spellCheck={false}
          onChange={(event) => setFilter(event.currentTarget.value)}
        />
      </div>
      {findOpen ? (
        <FloatingFindCard
          query={query}
          options={findOptions}
          current={total > 0 ? current + 1 : 0}
          total={total}
          capped={found.capped}
          invalid={found.invalid}
          focusToken={focusToken}
          onQueryChange={(next) => {
            setMatchIndex(0);
            setQueryState(next);
          }}
          onOptionsChange={(next) => {
            setMatchIndex(0);
            setFindOptionsState(next);
          }}
          onNext={() => total > 0 && setMatchIndex((current + 1) % total)}
          onPrev={() => total > 0 && setMatchIndex((current - 1 + total) % total)}
          onClose={closeFind}
        />
      ) : null}
      <div ref={scrollerRef} className="code-table-view__scroller">
        <table ref={tableRef} className="code-table-grid" style={{ width: tableWidth }} data-row-count={count}>
          <colgroup>
            <col style={{ width: GUTTER_WIDTH }} />
            {model.colWidths.map((w, idx) => (
              <col key={idx} style={{ width: w }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th scope="col" className="code-table-corner">
                #
              </th>
              {model.headers.map((header, idx) => {
                const activeSort = sort?.col === idx ? sort.dir : null;
                return (
                  <th key={idx} scope="col" className="is-sortable" title={header} onClick={() => toggleSort(idx)}>
                    <span className="code-table-grid__head">
                      <span className="code-table-grid__head-text">{header}</span>
                      {activeSort === "asc" ? (
                        <LineIcon icon={ArrowUp} size={12} aria-hidden="true" />
                      ) : activeSort === "desc" ? (
                        <LineIcon icon={ArrowDown} size={12} aria-hidden="true" />
                      ) : null}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            <SpacerRow height={start * pitch} span={span} />
            {rows}
            <SpacerRow height={(count - end) * pitch} span={span} />
          </tbody>
        </table>
      </div>
    </div>
  );
});
