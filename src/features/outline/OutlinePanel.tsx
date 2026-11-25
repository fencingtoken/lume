import { useEffect, useMemo, useRef } from "react";
import clsx from "clsx";
import {
  Box,
  Boxes,
  Braces,
  ListOrdered,
  ListTree,
  Lock,
  Package,
  Plug,
  SquareFunction,
  Tag,
  Type,
  Variable,
  type LucideIcon,
} from "lucide-react";
import { focusedTabIdOf, useAppStore } from "@/store/appStore";
import { isMarkdownPath } from "@/lib/language";
import { useT, type TKey } from "@/i18n";
import { EmptyState } from "@/ui/EmptyState";
import {
  requestCodeSymbolJump,
  scrollToHeading,
  useOutlineStore,
} from "@/features/viewer/markdown/outlineStore";
import {
  isCodeSymbolPath,
  type CodeSymbolKind,
} from "@/features/viewer/code/symbols";
import "./outline.css";

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/["\\]/g, "\\$&");
}

const SYMBOL_KIND_KEY: Record<CodeSymbolKind, TKey> = {
  function: "code.symbolKind.function",
  method: "code.symbolKind.method",
  class: "code.symbolKind.class",
  struct: "code.symbolKind.struct",
  interface: "code.symbolKind.interface",
  type: "code.symbolKind.type",
  enum: "code.symbolKind.enum",
  variable: "code.symbolKind.variable",
  constant: "code.symbolKind.constant",
  field: "code.symbolKind.field",
  module: "code.symbolKind.module",
};

const SYMBOL_KIND_ICON: Record<CodeSymbolKind, LucideIcon> = {
  function: SquareFunction,
  method: Braces,
  class: Box,
  struct: Boxes,
  interface: Plug,
  type: Type,
  enum: ListOrdered,
  variable: Variable,
  constant: Lock,
  field: Tag,
  module: Package,
};

export function OutlinePanel() {
  const t = useT();
  const tabs = useAppStore((state) => state.tabs);
  // The outline follows the focused split pane, not always the primary one.
  const focusedTabId = useAppStore((state) => focusedTabIdOf(state));
  const headings = useOutlineStore((state) => state.headings);
  const activeId = useOutlineStore((state) => state.activeId);
  const codeSymbolsByTab = useOutlineStore((state) => state.codeSymbols);
  const listRef = useRef<HTMLDivElement | null>(null);

  const activeTab = tabs.find((tab) => tab.id === focusedTabId) ?? null;
  const activePath = activeTab?.target.kind === "file" ? activeTab.target.path : null;
  const isMarkdown = activePath !== null && isMarkdownPath(activePath);
  const codeSymbols = activeTab ? codeSymbolsByTab[activeTab.id] ?? [] : [];
  const isCodeFile = activePath !== null && isCodeSymbolPath(activePath);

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

  if (isCodeFile) {
    return (
      <div className="outline">
        <div className="outline__head">
          <span className="outline__title">{t("code.symbols")}</span>
          {codeSymbols.length > 0 ? <span className="outline__count">{codeSymbols.length}</span> : null}
        </div>
        {codeSymbols.length === 0 ? (
          <EmptyState compact icon={ListTree} title={t("code.symbolsEmpty")} />
        ) : (
          <nav className="outline__nav" aria-label={t("code.symbols")}>
            <div className="outline__list">
              {codeSymbols.map((symbol) => {
                const SymbolIcon = SYMBOL_KIND_ICON[symbol.kind];
                const label = symbol.detail ? symbol.name + " " + symbol.detail : symbol.name;
                return (
                  <button
                    key={symbol.id}
                    type="button"
                    className="outline__item outline__item--symbol"
                    style={{ paddingLeft: 12 + symbol.depth * 13 }}
                    title={label + " · " + t(SYMBOL_KIND_KEY[symbol.kind])}
                    onClick={() => {
                      if (activeTab) requestCodeSymbolJump(activeTab.id, symbol.line);
                    }}
                  >
                    <SymbolIcon
                      size={13}
                      strokeWidth={1.9}
                      className={"outline__symbol-icon outline__symbol-icon--" + symbol.kind}
                      aria-hidden="true"
                    />
                    <span className="outline__label">
                      <span className="outline__text">{symbol.name}</span>
                      {symbol.detail ? (
                        <span className="outline__detail">{symbol.detail}</span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </nav>
        )}
      </div>
    );
  }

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
