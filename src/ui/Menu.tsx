import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";
import { LineIcon } from "@/ui/icon";

export interface MenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  shortcut?: string;
  /** Secondary line under the label (e.g. a file location). */
  detail?: string;
  /** Native tooltip, for labels that may be cut off. */
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
}

export interface MenuSeparator {
  id: string;
  separator: true;
}

export type MenuEntry = MenuItem | MenuSeparator;

interface MenuProps {
  x: number;
  y: number;
  items: MenuEntry[];
  onClose: () => void;
  minWidth?: number;
  /** Extra class on the menu surface, for feature-specific layouts. */
  className?: string;
  /** Portal target; defaults to document.body. Pass the fullscreen element so the menu stays visible there. */
  container?: Element | null;
}

/**
 * Menu groups (runs between separators) show icons on every row or on none,
 * so labels inside a group never jump. Returns the ids of rows that break it.
 */
export function rowsBreakingIconRule(items: MenuEntry[]): string[] {
  const broken: string[] = [];
  let group: MenuItem[] = [];
  const flush = () => {
    const withIcon = group.filter((item) => item.icon).length;
    if (withIcon > 0 && withIcon < group.length) broken.push(...group.filter((item) => !item.icon).map((item) => item.id));
    group = [];
  };
  for (const item of items) {
    if ("separator" in item) flush();
    else group.push(item);
  }
  flush();
  return broken;
}

export function Menu({ x, y, items, onClose, minWidth = 208, className, container }: MenuProps) {
  if (import.meta.env.DEV) {
    const broken = rowsBreakingIconRule(items);
    if (broken.length > 0) console.warn("Menu group mixes icon and icon-less rows:", broken.join(", "));
  }
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y, originX: 0, originY: 0 });
  const [activeIndex, setActiveIndex] = useState(-1);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin));
    const top = Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin));
    // Grow out of the trigger: the click point stays put as the origin even
    // when the menu is clamped away from the window edge.
    const originX = rect.width > 0 ? Math.min(100, Math.max(0, ((x - left) / rect.width) * 100)) : 0;
    const originY = rect.height > 0 ? Math.min(100, Math.max(0, ((y - top) / rect.height) * 100)) : 0;
    setPosition({ left, top, originX, originY });
  }, [x, y]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  const selectable = items.filter((item): item is MenuItem => !("separator" in item) && !item.disabled);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((current) => (current + delta + selectable.length) % Math.max(1, selectable.length));
      } else if (event.key === "Enter" && activeIndex >= 0) {
        event.preventDefault();
        const item = selectable[activeIndex];
        if (item) {
          item.onSelect?.();
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, selectable, onClose]);

  return createPortal(
    <div
      ref={ref}
      className={clsx("lm-menu", className)}
      style={{
        left: position.left,
        top: position.top,
        minWidth,
        transformOrigin: `${position.originX}% ${position.originY}%`,
      }}
      role="menu"
      onMouseMove={() => {
        // The pointer owns the highlight once the menu is open. Clearing the
        // keyboard-active item prevents two rows looking selected at once.
        if (activeIndex !== -1) setActiveIndex(-1);
      }}
    >
      {items.map((item) => {
        if ("separator" in item) return <div key={item.id} className="lm-menu__separator" role="separator" />;
        const Icon = item.icon;
        const index = selectable.indexOf(item);
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={clsx(
              "lm-menu__item",
              item.danger && "is-danger",
              activeIndex >= 0 && activeIndex === index && "is-active",
            )}
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              item.onSelect?.();
              onClose();
            }}
          >
            <span className="lm-menu__icon">{Icon ? <LineIcon icon={Icon} size={14} /> : null}</span>
            {item.detail ? (
              <span className="lm-menu__text">
                <span className="lm-menu__label">{item.label}</span>
                <span className="lm-menu__detail">{item.detail}</span>
              </span>
            ) : (
              <span className="lm-menu__label">{item.label}</span>
            )}
            {item.shortcut ? <span className="lm-menu__shortcut">{item.shortcut}</span> : null}
          </button>
        );
      })}
    </div>,
    container ?? document.body,
  );
}
