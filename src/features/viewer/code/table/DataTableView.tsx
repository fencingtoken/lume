import { memo, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowDown, ArrowUp, Table2 } from "lucide-react";
import { useT } from "@/i18n";
import { EmptyState } from "@/ui/EmptyState";
import { FloatingFindCard } from "@/ui/FloatingFindCard";
import { LineIcon } from "@/ui/icon";
import { useDomFind } from "@/features/viewer/shared/useDomFind";
import { useViewerFindTrigger } from "@/features/viewer/shared/useViewerFindTrigger";
import type { TabularModel, TabularRow } from "./tableData";
import "./table.css";

interface DataTableViewProps {
  model: TabularModel;
  onJumpToLine: (line: number) => void;
}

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
    cmp = ta.localeCompare(tb, undefined, { numeric: true, sensitivity: "base" });
  }
  return dir === "asc" ? cmp : -cmp;
}

export const DataTableView = memo(function DataTableView({ model, onJumpToLine }: DataTableViewProps) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);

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

  const domFind = useDomFind({
    contentRef: tableWrapRef,
    scrollerRef,
    revision: visibleRows,
    enabled: model.headers.length > 0,
  });
  useViewerFindTrigger(rootRef, domFind.openFind, model.headers.length > 0);

  if (model.headers.length === 0) {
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
      {domFind.open ? (
        <FloatingFindCard
          query={domFind.query}
          options={domFind.options}
          current={domFind.current}
          total={domFind.total}
          capped={domFind.capped}
          invalid={domFind.invalid}
          focusToken={domFind.focusToken}
          onQueryChange={domFind.setQuery}
          onOptionsChange={domFind.setOptions}
          onNext={domFind.nextMatch}
          onPrev={domFind.prevMatch}
          onClose={domFind.closeFind}
        />
      ) : null}
      <div ref={scrollerRef} className="code-table-view__scroller">
        <div ref={tableWrapRef}>
          <table className="code-table-grid">
            <colgroup>
              <col style={{ width: 48 }} />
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
                    <th
                      key={idx}
                      scope="col"
                      className="is-sortable"
                      title={header}
                      onClick={() => toggleSort(idx)}
                    >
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
              {visibleRows.map((row, rowIndex) => (
                <tr
                  key={row.sourceLine + ":" + rowIndex}
                  onDoubleClick={() => onJumpToLine(row.sourceLine)}
                  title={t("code.table.jumpRow", { n: row.sourceLine })}
                >
                  <th
                    scope="row"
                    className="code-table-rownum"
                    onClick={() => onJumpToLine(row.sourceLine)}
                  >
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
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
});
