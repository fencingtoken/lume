import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Search } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { Kbd } from "@/ui/Kbd";
import { MOTION, usePresence } from "@/hooks/useMotion";
import { commandsFor, COMMAND_GROUPS } from "./paletteModel";
import { LineIcon } from "@/ui/icon";

export function CommandPalette() {
  const t = useT();
  const open = useAppStore((state) => state.paletteOpen);
  const setOpen = useAppStore((state) => state.setPaletteOpen);
  const language = useAppStore((state) => state.settings.language);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [entering, setEntering] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { mounted, closing } = usePresence(open, MOTION.modalExit);

  useEffect(() => {
    if (!open) return;
    // Stagger runs once per open, not on every keystroke while filtering.
    setEntering(true);
    const timer = window.setTimeout(() => setEntering(false), 320);
    return () => window.clearTimeout(timer);
  }, [open]);

  const commands = useMemo(() => commandsFor(language), [language]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((command) => {
      const haystack = (command.label + " " + command.id + " " + (command.keywords ?? "")).toLowerCase();
      return q.split(/\s+/).every((part) => haystack.includes(part));
    });
  }, [commands, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    window.setTimeout(() => inputRef.current?.focus(), 10);
  }, [open]);

  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  useEffect(() => {
    if (!open) return;
    const element = listRef.current?.querySelector<HTMLElement>('[data-index="' + activeIndex + '"]');
    element?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  if (!mounted) return null;

  const run = (index: number) => {
    if (!open) return;
    const command = filtered[index];
    if (!command) return;
    setOpen(false);
    command.run();
  };

  return createPortal(
    <div
      className={clsx("palette-layer", closing && "is-closing")}
      onMouseDown={closing ? undefined : () => setOpen(false)}
      aria-hidden={closing ? true : undefined}
    >
      <div
        className={clsx("palette lm-slide-up", closing && "is-closing", entering && "is-entering")}
        role="dialog"
        aria-modal="true"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="palette__search">
          <LineIcon icon={Search} size={16} className="palette__search-icon" />
          <input
            ref={inputRef}
            className="palette__input"
            value={query}
            placeholder={t("palette.placeholder")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((index) => (filtered.length ? (index + 1) % filtered.length : 0));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((index) => (filtered.length ? (index - 1 + filtered.length) % filtered.length : 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                run(activeIndex);
              }
            }}
          />
          <Kbd keys="escape" />
        </div>
        <div className="palette__list" ref={listRef}>
          {filtered.length === 0 ? <div className="palette__empty">{t("palette.empty")}</div> : null}
          {COMMAND_GROUPS.map((group) => {
            const items = filtered.filter((command) => command.group === group.group);
            if (items.length === 0) return null;
            return (
              <div className="palette__group" key={group.group}>
                <div className="palette__group-label">{t(group.labelKey)}</div>
                {items.map((command) => {
                  const index = filtered.indexOf(command);
                  const Icon = command.icon;
                  return (
                    <button
                      key={command.id}
                      type="button"
                      data-index={index}
                      className={"palette__item" + (index === activeIndex ? " is-active" : "")}
                      style={{ "--palette-index": Math.min(index, 12) } as CSSProperties}
                      onMouseMove={() => setActiveIndex(index)}
                      onClick={() => run(index)}
                    >
                      <LineIcon icon={Icon} size={14} className="palette__item-icon" />
                      <span className="palette__item-label">{command.label}</span>
                      {command.shortcutLabel ? <span className="palette__item-shortcut">{command.shortcutLabel}</span> : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className="palette__hint">
          <span>↑↓</span>
          <span>{t("search.quickOpenHint")}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
