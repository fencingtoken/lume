import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import clsx from "clsx";
import type { LucideIcon } from "lucide-react";
import { LineIcon } from "@/ui/icon";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: LucideIcon;
}

interface SegmentedProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  size?: "sm" | "md";
  className?: string;
  /** Accessible name of the group, e.g. the settings row title. */
  "aria-label"?: string;
  /** Id of an element that describes the group, e.g. a settings row hint. */
  "aria-describedby"?: string;
}

/**
 * ARIA tabs with automatic activation: one tab stop (the selected option),
 * ←/→ move to the previous/next option, Home/End to the first/last, and the
 * selection follows focus.
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = "md",
  className,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
}: SegmentedProps<T>) {
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const focusIndex = selectedIndex >= 0 ? selectedIndex : 0;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = options.length - 1;
    let next = -1;
    if (event.key === "ArrowRight") next = index >= last ? 0 : index + 1;
    else if (event.key === "ArrowLeft") next = index <= 0 ? last : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    if (next < 0 || last < 0) return;
    event.preventDefault();
    event.stopPropagation();
    itemRefs.current[next]?.focus();
    if (options[next].value !== value) onChange(options[next].value);
  };

  return (
    <div
      className={clsx("lm-segmented", "lm-segmented--" + size, className)}
      role="tablist"
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
    >
      {options.map((option, index) => {
        const Icon = option.icon;
        const active = option.value === value;
        return (
          <button
            key={option.value}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={index === focusIndex ? 0 : -1}
            className={clsx("lm-segmented__item", active && "is-active")}
            aria-label={typeof option.label === "string" ? option.label : undefined}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {Icon ? <LineIcon icon={Icon} size={14} /> : null}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
