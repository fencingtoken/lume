import { memo } from "react";
import clsx from "clsx";
import { useT } from "@/i18n";
import type { SheetModel } from "./useWorkbook";

interface XlsxGridProps {
  sheet: SheetModel;
}

function columnName(index: number): string {
  let name = "";
  let value = index;
  while (value >= 0) {
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26) - 1;
  }
  return name;
}

/**
 * Read-only spreadsheet grid with sticky column letters and row numbers.
 * Cells are plain text: formatted values, no editing affordances.
 */
export const XlsxGrid = memo(function XlsxGrid({ sheet }: XlsxGridProps) {
  const t = useT();

  return (
    <table className="xlsx-grid" aria-label={sheet.name}>
      <colgroup>
        <col style={{ width: 46 }} />
        {sheet.colWidths.map((width, index) => (
          <col key={index} style={{ width }} />
        ))}
      </colgroup>
      <thead>
        <tr>
          <th
            scope="col"
            className="xlsx-corner"
            aria-label={t("office.xlsx.colHeader") + " / " + t("office.xlsx.rowHeader")}
          >
            #
          </th>
          {sheet.colWidths.map((_, index) => (
            <th key={index} scope="col" className="xlsx-colhead">
              {columnName(sheet.startCol + index)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sheet.cells.map((line, rowIndex) => (
          <tr key={rowIndex}>
            <th scope="row" className="xlsx-rowhead">
              {sheet.startRow + rowIndex + 1}
            </th>
            {line.map((cell, columnIndex) => (
              <td
                key={columnIndex}
                className={clsx(
                  "xlsx-cell",
                  cell.kind !== "empty" && "is-" + cell.kind,
                  cell.align === "right" && "is-right",
                  cell.align === "center" && "is-center",
                  cell.unresolved && "is-unresolved",
                )}
                title={
                  cell.formula
                    ? t("office.xlsx.formula") + ": =" + cell.formula
                    : cell.title
                }
              >
                {cell.text}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
});
