import { useEffect, useMemo, useRef } from "react";
import clsx from "clsx";
import { ListTree } from "lucide-react";
import { focusedTabIdOf, useAppStore } from "@/store/appStore";
import { isMarkdownPath } from "@/lib/language";
import { useT } from "@/i18n";
import { EmptyState } from "@/ui/EmptyState";
import { scrollToHeading, useOutlineStore } from "@/features/viewer/markdown/outlineStore";
import "./outline.css";

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

export function OutlinePanel() {
  const t = useT();
  const tabs = useAppStore((state) => state.tabs);
  // The outline follows the focused split pane, not always the primary one.
  const focusedTabId = useAppStore((state) => focusedTabIdOf(state));
  const headings = useOutlineStore((state) => state.headings);
  const activeId = useOutlineStore((state) => state.activeId);
  const listRef = useRef<HTMLDivElement | null>(null);

  const activeTab = tabs.find((tab) => tab.id === focusedTabId) ?? null;
  const activePath = activeTab?.target.kind === "file" ? activeTab.target.path : null;
  const isMarkdown = activePath !== null && isMarkdownPath(activePath);

  const minLevel = useMemo(() => {
    if (headings.length === 0) return 1;
    return headings.reduce((min, heading) => Math.min(min, heading.level), 6);
  }, [headings]);

  useEffect(() => {
    if (!activeId) return;
    const list = listRef.current;
    if (!list) return;
    const element = list.querySelector<HTMLElement>(
      '[data-outline-id="' + cssEscape(activeId) + '"]',
    );
    element?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  if (!isMarkdown) {
    return (
      <div className="outline">
        <div className="outline__head">
          <span className="outline__title">{t("markdown.outline")}</span>
        </div>
        <EmptyState compact icon={ListTree} title={t("markdown.outlineEmpty")} />
      </div>
    );
  }

  return (
    <div className="outline">
      <div className="outline__head">
        <span className="outline__title">{t("markdown.outline")}</span>
        {headings.length > 0 ? <span className="outline__count">{headings.length}</span> : null}
      </div>
      {headings.length === 0 ? (
        <EmptyState compact icon={ListTree} title={t("markdown.outlineEmpty")} />
      ) : (
        <nav className="outline__nav" aria-label={t("markdown.outline")}>
          <div className="outline__list" ref={listRef}>
            {headings.map((heading) => {
              const indent = Math.max(0, heading.level - minLevel);
              const active = heading.id === activeId;
              return (
                <button
                  key={heading.id}
                  type="button"
                  className={clsx("outline__item", active && "is-active")}
                  style={{ paddingLeft: 12 + indent * 13 }}
                  title={heading.text}
                  aria-current={active ? "location" : undefined}
                  data-outline-id={heading.id}
                  onClick={() => scrollToHeading(heading.id)}
                >
                  <span className="outline__marker" aria-hidden="true" />
                  <span className="outline__text">{heading.text}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}
    </div>
  );
}
