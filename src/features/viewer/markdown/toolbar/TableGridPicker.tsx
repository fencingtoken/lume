import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { useT } from "@/i18n";

export const GRID_MAX = 8;

interface TableGridPickerProps {
  onPick: (rows: number, cols: number) => void;
}

/**
 * Rows x columns grid (header row included). Pointer hover or arrow keys size
 * the table; click or Enter inserts it.
 */
export function TableGridPicker({ onPick }: TableGridPickerProps) {
  const t = useT();
  const [size, setSize] = useState({ rows: 3, cols: 3 });
  const cellsRef = useRef<HTMLDivElement>(null);
  // React only auto-focuses form controls; focus the grid itself on open.
  useEffect(() => cellsRef.current?.focus({ preventScroll: true }), []);
  const clamp = (n: number) => Math.max(1, Math.min(GRID_MAX, n));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, [number, number]> = {
      ArrowDown: [1, 0],
      ArrowUp: [-1, 0],
      ArrowRight: [0, 1],
      ArrowLeft: [0, -1],
    };
    const delta = step[event.key];
    if (delta) {
      event.preventDefault();
      setSize((s) => ({ rows: clamp(s.rows + delta[0]), cols: clamp(s.cols + delta[1]) }));
    } else if (event.key === "Home") {
      event.preventDefault();
      setSize({ rows: 1, cols: 1 });
    } else if (event.key === "End") {
      event.preventDefault();
      setSize({ rows: GRID_MAX, cols: GRID_MAX });
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onPick(size.rows, size.cols);
    }
  };

  const label = t("mdToolbar.tableSize", { rows: size.rows, cols: size.cols });
  return (
    <div className="md-tb-grid">
      <div
        className="md-tb-grid__cells"
        role="slider"
        ref={cellsRef}
        tabIndex={0}
        aria-label={t("mdToolbar.tableGrid")}
        aria-valuemin={1}
        aria-valuemax={GRID_MAX * GRID_MAX}
        aria-valuenow={size.rows * size.cols}
        aria-valuetext={label}
        data-testid="md-table-grid"
        onKeyDown={onKeyDown}
      >
        {Array.from({ length: GRID_MAX * GRID_MAX }, (_, i) => {
          const row = Math.floor(i / GRID_MAX) + 1;
          const col = (i % GRID_MAX) + 1;
          return (
            <span
              key={i}
              className={clsx("md-tb-grid__cell", row <= size.rows && col <= size.cols && "is-on", row === 1 && "is-header")}
              onMouseEnter={() => setSize({ rows: row, cols: col })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(row, col)}
            />
          );
        })}
      </div>
      <div className="md-tb-grid__label" aria-hidden="true">
        {label}
      </div>
    </div>
  );
}
