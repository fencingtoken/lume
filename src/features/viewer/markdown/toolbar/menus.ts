import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BetweenHorizontalEnd, BetweenHorizontalStart,
  BetweenVerticalEnd, BetweenVerticalStart, Sigma, SquareFunction, Trash2,
} from "lucide-react";
import type { Command, EditorView } from "@codemirror/view";
import type { TFn } from "@/i18n";
import type { MenuEntry } from "@/ui/Menu";
import {
  addColumnLeft, addColumnRight, addRowAbove, addRowBelow, deleteColumn, deleteRow,
  moveColumnLeft, moveColumnRight, moveRowDown, moveRowUp, setColumnAlignment, type TableInfo,
} from "../live/table";
import { insertMath } from "./commands";
import { run } from "./actions";

export function mathMenu(t: TFn, view: EditorView | null): MenuEntry[] {
  return [
    { id: "math-inline", label: t("mdToolbar.math"), icon: Sigma, shortcut: "$", onSelect: () => run(view, insertMath(false)) },
    { id: "math-block", label: t("mdToolbar.mathBlock"), icon: SquareFunction, shortcut: "$$", onSelect: () => run(view, insertMath(true)) },
  ];
}

/** Row, column and alignment actions for the table at the cursor (md-live's commands). */
export function tableMenu(t: TFn, view: EditorView | null, table: TableInfo | null): MenuEntry[] {
  if (!table) return [];
  const exec = (cmd: Command) => () => {
    if (!view) return;
    cmd(view);
    view.focus();
  };
  const lastRow = table.rows.length - 1;
  const lastCol = Math.max(0, ...table.rows.map((r) => r.length)) - 1;
  const align = table.align[table.col] ?? "none";
  const check = (a: string) => (align === a ? "✓" : undefined);
  return [
    { id: "row-above", label: t("mdToolbar.rowAbove"), icon: BetweenHorizontalStart, disabled: table.row === 0, onSelect: exec(addRowAbove) },
    { id: "row-below", label: t("mdToolbar.rowBelow"), icon: BetweenHorizontalEnd, onSelect: exec(addRowBelow) },
    { id: "col-left", label: t("mdToolbar.colLeft"), icon: BetweenVerticalStart, onSelect: exec(addColumnLeft) },
    { id: "col-right", label: t("mdToolbar.colRight"), icon: BetweenVerticalEnd, onSelect: exec(addColumnRight) },
    { id: "sep-move", separator: true },
    { id: "row-up", label: t("mdToolbar.moveRowUp"), icon: ArrowUp, disabled: table.row <= 1, onSelect: exec(moveRowUp) },
    { id: "row-down", label: t("mdToolbar.moveRowDown"), icon: ArrowDown, disabled: table.row === 0 || table.row >= lastRow, onSelect: exec(moveRowDown) },
    { id: "col-move-left", label: t("mdToolbar.moveColLeft"), icon: ArrowLeft, disabled: table.col <= 0, onSelect: exec(moveColumnLeft) },
    { id: "col-move-right", label: t("mdToolbar.moveColRight"), icon: ArrowRight, disabled: table.col >= lastCol, onSelect: exec(moveColumnRight) },
    { id: "sep-align", separator: true },
    { id: "align-left", label: t("mdToolbar.alignLeft"), shortcut: check("left"), onSelect: exec(setColumnAlignment("left")) },
    { id: "align-center", label: t("mdToolbar.alignCenter"), shortcut: check("center"), onSelect: exec(setColumnAlignment("center")) },
    { id: "align-right", label: t("mdToolbar.alignRight"), shortcut: check("right"), onSelect: exec(setColumnAlignment("right")) },
    { id: "align-none", label: t("mdToolbar.alignNone"), shortcut: check("none"), onSelect: exec(setColumnAlignment("none")) },
    { id: "sep-delete", separator: true },
    { id: "delete-row", label: t("mdToolbar.deleteRow"), icon: Trash2, danger: true, disabled: table.row === 0, onSelect: exec(deleteRow) },
    { id: "delete-col", label: t("mdToolbar.deleteCol"), icon: Trash2, danger: true, disabled: lastCol <= 0, onSelect: exec(deleteColumn) },
  ];
}
