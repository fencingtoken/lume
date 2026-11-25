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
}

export function Segmented<T extends string>({ value, options, onChange, size = "md", className }: SegmentedProps<T>) {
  return (
    <div className={clsx("lm-segmented", "lm-segmented--" + size, className)} role="tablist">
      {options.map((option) => {
        const Icon = option.icon;
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            className={clsx("lm-segmented__item", active && "is-active")}
            onClick={() => onChange(option.value)}
          >
            {Icon ? <LineIcon icon={Icon} size={14} /> : null}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
