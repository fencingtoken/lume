import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { useT } from "@/i18n";
import type { ReferenceLocation } from "@/features/codeintel/provider/definitionProvider";
import { groupReferences, previewParts } from "./references";
import type { ReferencesState } from "./hooks/useReferences";
import "./references.css";

interface ReferencesPanelProps {
  state: ReferencesState;
  onOpen: (item: ReferenceLocation) => void;
  onClose: () => void;
}

const MARGIN = 8;
const PAGE = 8;

/**
 * Results of a semantic Find All References: grouped by file, one source line
 * per row, the lookup site marked. Arrow keys / Home / End / Page keys move,
 * Enter opens, Escape closes. Uses the menu surface, so it opens with the
 * house pop-in (reduced motion handled globally).
 */
export function ReferencesPanel({ state, onOpen, onClose }: ReferencesPanelProps) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const listId = useId();
  const groups = useMemo(() => groupReferences(state.items), [state.items]);
  const [active, setActive] = useState(() => Math.max(0, state.current));
  const [position, setPosition] = useState({ left: state.x, top: state.y });

  useEffect(() => setActive(Math.max(0, state.current)), [state.current, state.items]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const left = Math.min(state.x, window.innerWidth - rect.width - MARGIN);
    const top = Math.min(state.y, window.innerHeight - rect.height - MARGIN);
    setPosition({ left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) });
  }, [state.x, state.y, state.status, state.items]);

  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  useEffect(() => {
    const row = ref.current?.querySelector<HTMLElement>('[data-ref-index="' + active + '"]');
    row?.scrollIntoView({ block: "nearest" });
  }, [active, state.status]);

  const count = state.items.length;
  const onKeyDown = (event: KeyboardEvent) => {
    const move = (to: number) => {
      event.preventDefault();
      if (count > 0) setActive(Math.min(count - 1, Math.max(0, to)));
    };
    if (event.key === "ArrowDown") move(active + 1);
    else if (event.key === "ArrowUp") move(active - 1);
    else if (event.key === "PageDown") move(active + PAGE);
    else if (event.key === "PageUp") move(active - PAGE);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(count - 1);
    else if (event.key === "Enter") {
      event.preventDefault();
      const item = state.items[active];
      if (item) onOpen(item);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else return;
    // The editor and global shortcuts must not see list keys.
    event.stopPropagation();
  };

  const loading = state.status === "loading";
  const summary = loading
    ? t("code.references.loading")
    : groups.length === 1
      ? t("code.references.summaryOneFile", { n: count })
      : t("code.references.summary", { n: count, files: groups.length });

  return createPortal(
    <div
      ref={ref}
      className="lm-menu code-references"
      style={{ left: position.left, top: position.top }}
      role="dialog"
      aria-label={t("code.references.title", { name: state.name })}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="code-references__header">
        <span className="code-references__name">{state.name}</span>
        <span className="code-references__summary" role="status">
          {summary}
        </span>
      </div>
      {loading ? null : (
        <div
          className="code-references__list"
          role="listbox"
          id={listId}
          aria-label={summary}
          aria-activedescendant={listId + "-" + active}
        >
          {groups.map((group) => (
            <div key={group.path} className="code-references__group" role="group" aria-label={group.file}>
              <div className="code-references__file" title={group.path}>
                <span className="code-references__file-name">{group.file}</span>
                {group.folder ? <span className="code-references__folder">{group.folder}</span> : null}
                <span className="code-references__count">{group.rows.length}</span>
              </div>
              {group.rows.map(({ item, index }) => {
                const [before, match, after] = previewParts(item.preview, item.name);
                const isCurrent = index === state.current;
                return (
                  <div
                    key={index}
                    id={listId + "-" + index}
                    data-ref-index={index}
                    role="option"
                    aria-selected={index === active}
                    aria-current={isCurrent ? "location" : undefined}
                    className={clsx(
                      "code-references__row",
                      index === active && "is-active",
                      isCurrent && "is-current",
                    )}
                    onMouseMove={() => index !== active && setActive(index)}
                    onClick={() => onOpen(item)}
                  >
                    <span className="code-references__line">{item.line}</span>
                    <span className="code-references__preview">
                      {before}
                      {match ? <mark>{match}</mark> : null}
                      {after}
                    </span>
                    {item.via ? (
                      <span className="code-references__tag">
                        {t(item.via === "interface" ? "code.references.viaInterface" : "code.references.viaImplementation", {
                          name: item.viaName ?? "",
                        }).trim()}
                      </span>
                    ) : null}
                    {isCurrent ? (
                      <span className="code-references__tag">{t("code.references.current")}</span>
                    ) : item.isDefinition ? (
                      <span className="code-references__tag">{t("code.references.definition")}</span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>,
    document.body,
  );
}
