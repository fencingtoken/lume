import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";
import { MOTION } from "./useMotion";

export interface MenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  shortcut?: string;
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
}

export function Menu({ x, y, items, onClose, minWidth = 208 }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  const [activeIndex, setActiveIndex] = useState(-1);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(x, window.innerWidth - rect.width - margin);
    const top = Math.min(y, window.innerHeight - rect.height - margin);
    setPosition({ left: Math.max(margin, left), top: Math.max(margin, top) });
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
      className="lm-menu"
      style={{ left: position.left, top: position.top, minWidth }}
      role="menu"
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
              "lm-reveal",
              item.danger && "is-danger",
              activeIndex === index && "is-active",
            )}
            style={{ "--reveal-index": Math.min(index, MOTION.staggerCap) } as CSSProperties}
            disabled={item.disabled}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => {
              item.onSelect?.();
              onClose();
            }}
          >
            <span className="lm-menu__icon">{Icon ? <Icon size={14} /> : null}</span>
            <span className="lm-menu__label">{item.label}</span>
            {item.shortcut ? <span className="lm-menu__shortcut">{item.shortcut}</span> : null}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
