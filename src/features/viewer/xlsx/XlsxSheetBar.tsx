import { useRef } from "react";
import clsx from "clsx";
import { useT } from "@/i18n";
import { formatBytes } from "@/lib/format";
import type { SheetModel } from "./useWorkbook";

interface XlsxSheetBarProps {
  sheets: SheetModel[];
  activeIndex: number;
  fileSize: number | null;
  onSelect: (index: number) => void;
}

/**
 * Sheet tabs under the toolbar. Arrow keys move between sheets, matching the
 * tablist pattern, and the active sheet's dimensions sit quietly on the right.
 */
export function XlsxSheetBar({ sheets, activeIndex, fileSize, onSelect }: XlsxSheetBarProps) {
  const t = useT();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const active = sheets.find((sheet) => sheet.index === activeIndex) ?? sheets[0];

  function focusSheet(index: number) {
    const next = Math.min(sheets.length - 1, Math.max(0, index));
    onSelect(next);
    refs.current[next]?.focus();
  }

  return (
    <div
      className="xlsx-sheetbar"
      role="tablist"
      aria-label={t("office.xlsx.title")}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight") {
          event.preventDefault();
          focusSheet(activeIndex + 1);
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          focusSheet(activeIndex - 1);
        } else if (event.key === "Home") {
          event.preventDefault();
          focusSheet(0);
        } else if (event.key === "End") {
          event.preventDefault();
          focusSheet(sheets.length - 1);
        }
      }}
    >
      <div className="xlsx-sheetbar__tabs">
        {sheets.map((sheet) => {
          const selected = sheet.index === activeIndex;
          return (
            <button
              key={sheet.index}
              ref={(node) => {
                refs.current[sheet.index] = node;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className={clsx("xlsx-tab", selected && "is-active")}
              title={sheet.name}
              aria-label={t("office.xlsx.sheet") + ": " + sheet.name}
              onClick={() => onSelect(sheet.index)}
            >
              <span className="xlsx-tab__name">{sheet.name}</span>
            </button>
          );
        })}
      </div>

      <span className="xlsx-sheetbar__spacer" />

      {active && !active.isEmpty ? (
        <span className="xlsx-sheetbar__meta">
          {t("office.xlsx.rows", { n: active.rows, m: active.cols })}
          {fileSize !== null ? " · " + formatBytes(fileSize) : ""}
        </span>
      ) : null}
      <span className="xlsx-sheetbar__readonly">{t("office.xlsx.readOnly")}</span>
    </div>
  );
}
