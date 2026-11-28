import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, ListTree, Search, X } from "lucide-react";
import { focusedTabIdOf, useAppStore } from "@/store/appStore";
import { isMarkdownPath, viewerKindForPath } from "@/lib/language";
import { UI_TEXT_SIZE_EVENT } from "@/lib/uiTextSize";
import { useT, type TKey } from "@/i18n";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import {
  requestCodeSymbolJump,
  requestPdfPageJump,
  scrollToHeading,
  useOutlineStore,
  type PdfOutlineEntry,
} from "@/features/viewer/markdown/outlineStore";
import {
  isCodeSymbolPath,
  type CodeSymbol,
  type CodeSymbolKind,
} from "@/features/codeintel/symbols";
import { SYMBOL_KIND_ICON } from "@/features/viewer/code/definitionKinds";
import {
  renderIndices,
  scrollWindow,
  windowCovers,
  type RowWindow,
} from "@/features/explorer/virtualRows";
import { DEFAULT_PITCH, listHeight, parsePitch, revealScrollTop } from "./outlineRows";
import { visibleOutlineItems } from "./outlineTree";
import "./outline.css";
import { LineIcon } from "@/ui/icon";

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

const indentStyle = (top: number, indent: number) => ({ top, paddingLeft: 12 + indent * 13 });

interface TwistyProps {
  hasChildren: boolean;
  collapsed: boolean;
  onToggle: (event: ReactMouseEvent) => void;
}

function Twisty({ hasChildren, collapsed, onToggle }: TwistyProps) {
  if (!hasChildren) return null;
  return (
    <span
      role="button"
      tabIndex={-1}
      className="outline__twisty"
      aria-hidden="true"
      onClick={onToggle}
    >
      <LineIcon icon={collapsed ? ChevronRight : ChevronDown} size={12} />
    </span>
  );
}

interface HeadingRowProps {
  id: string;
  text: string;
  indent: number;
  top: number;
  index: number;
  active: boolean;
  hasChildren: boolean;
  collapsed: boolean;
  onToggleFold: (id: string) => void;
}

const HeadingRow = memo(function HeadingRow({
  id,
  text,
  indent,
  top,
  index,
  active,
  hasChildren,
  collapsed,
  onToggleFold,
}: HeadingRowProps) {
  return (
    <button
      type="button"
      className={clsx("outline__item", active && "is-active")}
      style={indentStyle(top, indent)}
      title={text}
      aria-current={active ? "location" : undefined}
      data-outline-id={id}
      data-index={index}
      onClick={() => scrollToHeading(id)}
    >
      <Twisty
        hasChildren={hasChildren}
        collapsed={collapsed}
        onToggle={(e) => {
          e.stopPropagation();
          onToggleFold(id);
        }}
      />
      <span className="outline__marker" aria-hidden="true" />
      <span className="outline__text">{text}</span>
    </button>
  );
});

interface SymbolRowProps {
  tabId: string;
  id: string;
  name: string;
  detail: string;
  kind: CodeSymbolKind;
  kindLabel: string;
  line: number;
  depth: number;
  top: number;
  index: number;
  active: boolean;
  hasChildren: boolean;
  collapsed: boolean;
  onToggleFold: (id: string) => void;
}

const SymbolRow = memo(function SymbolRow({
  tabId,
  id,
  name,
  detail,
  kind,
  kindLabel,
  line,
  depth,
  top,
  index,
  active,
  hasChildren,
  collapsed,
  onToggleFold,
}: SymbolRowProps) {
  const SymbolIcon = SYMBOL_KIND_ICON[kind];
  const label = detail ? name + " " + detail : name;
  return (
    <button
      type="button"
      className={clsx("outline__item outline__item--symbol", active && "is-active")}
      style={indentStyle(top, depth)}
      title={label + " · " + kindLabel}
      aria-current={active ? "location" : undefined}
      data-outline-id={id}
      data-index={index}
      onClick={() => requestCodeSymbolJump(tabId, line)}
    >
      <Twisty
        hasChildren={hasChildren}
        collapsed={collapsed}
        onToggle={(e) => {
          e.stopPropagation();
          onToggleFold(id);
        }}
      />
      <LineIcon
        icon={SymbolIcon}
        size={14}
        className={"outline__symbol-icon outline__symbol-icon--" + kind}
        aria-hidden="true"
      />
      <span className="outline__label">
        <span className="outline__text">{name}</span>
        {detail ? <span className="outline__detail">{detail}</span> : null}
      </span>
    </button>
  );
});

interface PdfRowProps {
  tabId: string;
  entry: PdfOutlineEntry;
  top: number;
  index: number;
  active: boolean;
  hasChildren: boolean;
  collapsed: boolean;
  onToggleFold: (id: string) => void;
}

const PdfRow = memo(function PdfRow({
  tabId,
  entry,
  top,
  index,
  active,
  hasChildren,
  collapsed,
  onToggleFold,
}: PdfRowProps) {
  return (
    <button
      type="button"
      className={clsx("outline__item", active && "is-active")}
      style={indentStyle(top, entry.depth)}
      title={entry.title + " · p." + entry.pageNumber}
      aria-current={active ? "location" : undefined}
      data-outline-id={entry.id}
      data-index={index}
      onClick={() => requestPdfPageJump(tabId, entry.pageNumber)}
    >
      <Twisty
        hasChildren={hasChildren}
        collapsed={collapsed}
        onToggle={(e) => {
          e.stopPropagation();
          onToggleFold(entry.id);
        }}
      />
      <span className="outline__marker" aria-hidden="true" />
      <span className="outline__text">{entry.title}</span>
      <span className="outline__page">{entry.pageNumber}</span>
    </button>
  );
});

interface OutlineListProps {
  label: string;
  count: number;
  activeIndex: number;
  activeKey: string | null;
  renderRow: (index: number, top: number) => ReactNode;
}

interface Viewport {
  scrollTop: number;
  height: number;
  offset: number;
}

function OutlineList({ label, count, activeIndex, activeKey, renderRow }: OutlineListProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const [pitch, setPitch] = useState(DEFAULT_PITCH);
  const pitchRef = useRef(pitch);
  pitchRef.current = pitch;
  const countRef = useRef(count);
  countRef.current = count;
  const [win, setWin] = useState<RowWindow>(() => ({ start: 0, end: 64 }));
  const winRef = useRef(win);
  winRef.current = win;
  const viewRef = useRef<Viewport>({ scrollTop: 0, height: 0, offset: 0 });
  const [focusIndex, setFocusIndex] = useState<number | null>(null);

  const moveWindow = useCallback((delta: number, sync: boolean) => {
    const view = viewRef.current;
    const next = scrollWindow(winRef.current, view.scrollTop - view.offset, view.height, pitchRef.current, delta, countRef.current);
    if (!next) return;
    winRef.current = next.window;
    if (sync && next.urgent) flushSync(() => setWin(next.window));
    else setWin(next.window);
  }, []);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const readStyle = () => {
      const style = getComputedStyle(nav);
      viewRef.current.offset = Number.parseFloat(style.paddingTop) || 0;
      const next = parsePitch(style.getPropertyValue("--outline-row-h"));
      if (next !== pitchRef.current) {
        pitchRef.current = next;
        setPitch(next);
      }
    };
    const onScroll = () => {
      const top = nav.scrollTop;
      const delta = top - viewRef.current.scrollTop;
      viewRef.current.scrollTop = top;
      moveWindow(delta, true);
    };
    const resize = new ResizeObserver(() => {
      viewRef.current.height = nav.clientHeight;
      viewRef.current.scrollTop = nav.scrollTop;
      readStyle();
      moveWindow(0, false);
    });
    resize.observe(nav);
    const onTextSize = () => {
      readStyle();
      moveWindow(0, false);
    };
    nav.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener(UI_TEXT_SIZE_EVENT, onTextSize);
    return () => {
      nav.removeEventListener("scroll", onScroll);
      window.removeEventListener(UI_TEXT_SIZE_EVENT, onTextSize);
      resize.disconnect();
    };
  }, [moveWindow]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view.height <= 0) return;
    const max = Math.max(0, view.offset + listHeight(count, pitchRef.current) + 20 - view.height);
    if (view.scrollTop > max) view.scrollTop = max;
    moveWindow(0, false);
  }, [count, moveWindow]);

  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  useEffect(() => {
    if (activeKey === null) return;
    const frame = requestAnimationFrame(() => {
      const nav = navRef.current;
      const index = activeIndexRef.current;
      if (!nav || index < 0) return;
      const view = viewRef.current;
      const pitchNow = pitchRef.current;
      const target = revealScrollTop(index, pitchNow, view.offset, view.scrollTop, view.height);
      if (target === null) return;
      const rows = { start: Math.floor((target - view.offset) / pitchNow), end: Math.ceil((target - view.offset + view.height) / pitchNow) };
      rows.start = Math.max(0, rows.start);
      if (!windowCovers(winRef.current, rows)) {
        const next = scrollWindow({ start: 0, end: 0 }, target - view.offset, view.height, pitchNow, 0, countRef.current);
        if (next) {
          winRef.current = next.window;
          flushSync(() => setWin(next.window));
        }
      }
      view.scrollTop = target;
      nav.scrollTop = target;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeKey]);

  const onFocus = useCallback((event: FocusEvent<HTMLElement>) => {
    const raw = (event.target as HTMLElement).dataset.index;
    setFocusIndex(raw === undefined ? null : Number(raw));
  }, []);
  const onBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusIndex(null);
  }, []);

  const extra = focusIndex !== null ? [focusIndex - 1, focusIndex, focusIndex + 1] : [];
  const indices = renderIndices(win, count, extra);
  return (
    <nav className="outline__nav" aria-label={label} ref={navRef} onFocus={onFocus} onBlur={onBlur}>
      <div className="outline__list" style={{ height: listHeight(count, pitch) }}>
        {indices.map((index) => renderRow(index, index * pitch))}
      </div>
    </nav>
  );
}

interface OutlineControlsProps {
  filter: string;
  onFilterChange: (next: string) => void;
  canFold: boolean;
  allFolded: boolean;
  onToggleFoldAll: () => void;
}

function OutlineFilterBar({ filter, onFilterChange }: { filter: string; onFilterChange: (next: string) => void }) {
  const t = useT();
  return (
    <div className="outline__filter">
      <div className="outline__filter-box">
        <LineIcon icon={Search} size={12} aria-hidden="true" />
        <input
          type="text"
          className="outline__filter-input"
          value={filter}
          placeholder={t("markdown.outlineFilter")}
          aria-label={t("markdown.outlineFilter")}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => onFilterChange(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && filter) {
              e.preventDefault();
              e.stopPropagation();
              onFilterChange("");
            }
          }}
        />
        {filter ? (
          <button
            type="button"
            className="outline__filter-clear"
            aria-label={t("common.clear" as TKey)}
            onClick={() => onFilterChange("")}
          >
            <LineIcon icon={X} size={12} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function OutlinePanel() {
  const t = useT();
  const tabs = useAppStore((state) => state.tabs);
  const focusedTabId = useAppStore((state) => focusedTabIdOf(state));
  const headings = useOutlineStore((state) => state.headings);
  const activeId = useOutlineStore((state) => state.activeId);
  const codeSymbolsByTab = useOutlineStore((state) => state.codeSymbols);
  const activeSymbolByTab = useOutlineStore((state) => state.activeSymbolIds);
  const pdfOutlinesByTab = useOutlineStore((state) => state.pdfOutlines);
  const activePdfByTab = useOutlineStore((state) => state.activePdfIds);

  const activeTab = tabs.find((tab) => tab.id === focusedTabId) ?? null;
  const activePath = activeTab?.target.kind === "file" ? activeTab.target.path : null;
  const viewerKind = activePath ? viewerKindForPath(activePath) : null;
  const isMarkdownOrNotebook = activePath !== null && (isMarkdownPath(activePath) || viewerKind === "notebook");
  const isPdf = viewerKind === "pdf";
  const isCodeFile = activePath !== null && isCodeSymbolPath(activePath);
  const tabId = activeTab?.id ?? "";

  const [filter, setFilter] = useState("");
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setFilter("");
    setCollapsedIds(new Set());
  }, [tabId]);

  const toggleFold = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const codeSymbols = activeTab ? codeSymbolsByTab[activeTab.id] ?? [] : [];
  const activeSymbolId = activeTab ? activeSymbolByTab[activeTab.id] ?? null : null;
  const pdfOutline = activeTab ? pdfOutlinesByTab[activeTab.id] ?? [] : [];
  const activePdfId = activeTab ? activePdfByTab[activeTab.id] ?? null : null;

  const minLevel = useMemo(() => {
    if (headings.length === 0) return 1;
    return headings.reduce((min, heading) => Math.min(min, heading.level), 6);
  }, [headings]);

  const normalizedHeadings = useMemo(
    () =>
      headings.map((h) => ({
        id: h.id,
        depth: Math.max(0, h.level - minLevel),
        text: h.text,
        raw: h,
      })),
    [headings, minLevel],
  );

  const normalizedSymbols = useMemo(
    () =>
      codeSymbols.map((s: CodeSymbol) => ({
        id: s.id,
        depth: s.depth,
        text: s.name,
        detail: s.detail,
        raw: s,
      })),
    [codeSymbols],
  );

  const normalizedPdf = useMemo(
    () =>
      pdfOutline.map((p) => ({
        id: p.id,
        depth: p.depth,
        text: p.title,
        raw: p,
      })),
    [pdfOutline],
  );

  const visibleHeadings = useMemo(
    () => visibleOutlineItems(normalizedHeadings, filter, collapsedIds),
    [normalizedHeadings, filter, collapsedIds],
  );

  const visibleSymbols = useMemo(
    () => visibleOutlineItems(normalizedSymbols, filter, collapsedIds),
    [normalizedSymbols, filter, collapsedIds],
  );

  const visiblePdf = useMemo(
    () => visibleOutlineItems(normalizedPdf, filter, collapsedIds),
    [normalizedPdf, filter, collapsedIds],
  );

  const toggleFoldAll = (items: readonly { id: string; depth: number }[]) => {
    const parents: string[] = [];
    for (let i = 0; i < items.length - 1; i += 1) {
      if (items[i + 1]!.depth > items[i]!.depth) parents.push(items[i]!.id);
    }
    if (parents.length === 0) return;
    const allCollapsed = parents.every((id) => collapsedIds.has(id));
    setCollapsedIds(allCollapsed ? new Set() : new Set(parents));
  };

  if (isCodeFile) {
    const canFold = normalizedSymbols.some((s, i) => i + 1 < normalizedSymbols.length && normalizedSymbols[i + 1]!.depth > s.depth);
    const activeSymIndex = activeSymbolId ? visibleSymbols.findIndex((entry) => entry.item.id === activeSymbolId) : -1;
    return (
      <div className="outline">
        <div className="outline__head">
          <span className="outline__title">{t("code.symbols")}</span>
          <div className="outline__head-right">
            {canFold ? (
              <IconButton
                icon={collapsedIds.size > 0 ? ChevronsUpDown : ChevronsDownUp}
                size="sm"
                label={collapsedIds.size > 0 ? t("markdown.outlineExpandAll") : t("markdown.outlineCollapseAll")}
                tip={collapsedIds.size > 0 ? t("markdown.outlineExpandAll") : t("markdown.outlineCollapseAll")}
                onClick={() => toggleFoldAll(normalizedSymbols)}
              />
            ) : null}
            {codeSymbols.length > 0 ? <span className="outline__count">{codeSymbols.length}</span> : null}
          </div>
        </div>
        {codeSymbols.length >= 6 ? <OutlineFilterBar filter={filter} onFilterChange={setFilter} /> : null}
        {codeSymbols.length === 0 ? (
          <EmptyState compact icon={ListTree} title={t("code.symbolsEmpty")} />
        ) : visibleSymbols.length === 0 ? (
          <EmptyState compact icon={Search} title={t("markdown.outlineNoMatch")} />
        ) : (
          <OutlineList
            label={t("code.symbols")}
            count={visibleSymbols.length}
            activeIndex={activeSymIndex}
            activeKey={activeSymbolId}
            renderRow={(index, top) => {
              const entry = visibleSymbols[index]!;
              const symbol = entry.item.raw;
              return (
                <SymbolRow
                  key={symbol.id}
                  tabId={tabId}
                  id={symbol.id}
                  name={symbol.name}
                  detail={symbol.detail ?? ""}
                  kind={symbol.kind}
                  kindLabel={t(SYMBOL_KIND_KEY[symbol.kind])}
                  line={symbol.line}
                  depth={symbol.depth}
                  top={top}
                  index={index}
                  active={symbol.id === activeSymbolId}
                  hasChildren={entry.hasChildren}
                  collapsed={entry.collapsed}
                  onToggleFold={toggleFold}
                />
              );
            }}
          />
        )}
      </div>
    );
  }

  if (isPdf) {
    const canFold = normalizedPdf.some((p, i) => i + 1 < normalizedPdf.length && normalizedPdf[i + 1]!.depth > p.depth);
    const activePdfIndex = activePdfId ? visiblePdf.findIndex((entry) => entry.item.id === activePdfId) : -1;
    return (
      <div className="outline">
        <div className="outline__head">
          <span className="outline__title">{t("markdown.outline")}</span>
          <div className="outline__head-right">
            {canFold ? (
              <IconButton
                icon={collapsedIds.size > 0 ? ChevronsUpDown : ChevronsDownUp}
                size="sm"
                label={collapsedIds.size > 0 ? t("markdown.outlineExpandAll") : t("markdown.outlineCollapseAll")}
                tip={collapsedIds.size > 0 ? t("markdown.outlineExpandAll") : t("markdown.outlineCollapseAll")}
                onClick={() => toggleFoldAll(normalizedPdf)}
              />
            ) : null}
            {pdfOutline.length > 0 ? <span className="outline__count">{pdfOutline.length}</span> : null}
          </div>
        </div>
        {pdfOutline.length >= 6 ? <OutlineFilterBar filter={filter} onFilterChange={setFilter} /> : null}
        {pdfOutline.length === 0 ? (
          <EmptyState compact icon={ListTree} title={t("markdown.outlineEmpty")} />
        ) : visiblePdf.length === 0 ? (
          <EmptyState compact icon={Search} title={t("markdown.outlineNoMatch")} />
        ) : (
          <OutlineList
            label={t("markdown.outline")}
            count={visiblePdf.length}
            activeIndex={activePdfIndex}
            activeKey={activePdfId}
            renderRow={(index, top) => {
              const entry = visiblePdf[index]!;
              return (
                <PdfRow
                  key={entry.item.id}
                  tabId={tabId}
                  entry={entry.item.raw}
                  top={top}
                  index={index}
                  active={entry.item.id === activePdfId}
                  hasChildren={entry.hasChildren}
                  collapsed={entry.collapsed}
                  onToggleFold={toggleFold}
                />
              );
            }}
          />
        )}
      </div>
    );
  }

  if (!isMarkdownOrNotebook) {
    return (
      <div className="outline">
        <div className="outline__head">
          <span className="outline__title">{t("markdown.outline")}</span>
        </div>
        <EmptyState compact icon={ListTree} title={t("markdown.outlineEmpty")} />
      </div>
    );
  }

  const canFold = normalizedHeadings.some((h, i) => i + 1 < normalizedHeadings.length && normalizedHeadings[i + 1]!.depth > h.depth);
  const activeHeadingIndex = activeId ? visibleHeadings.findIndex((entry) => entry.item.id === activeId) : -1;

  return (
    <div className="outline">
      <div className="outline__head">
        <span className="outline__title">{t("markdown.outline")}</span>
        <div className="outline__head-right">
          {canFold ? (
            <IconButton
              icon={collapsedIds.size > 0 ? ChevronsUpDown : ChevronsDownUp}
              size="sm"
              label={collapsedIds.size > 0 ? t("markdown.outlineExpandAll") : t("markdown.outlineCollapseAll")}
              tip={collapsedIds.size > 0 ? t("markdown.outlineExpandAll") : t("markdown.outlineCollapseAll")}
              onClick={() => toggleFoldAll(normalizedHeadings)}
            />
          ) : null}
          {headings.length > 0 ? <span className="outline__count">{headings.length}</span> : null}
        </div>
      </div>
      {headings.length >= 6 ? <OutlineFilterBar filter={filter} onFilterChange={setFilter} /> : null}
      {headings.length === 0 ? (
        <EmptyState compact icon={ListTree} title={t("markdown.outlineEmpty")} />
      ) : visibleHeadings.length === 0 ? (
        <EmptyState compact icon={Search} title={t("markdown.outlineNoMatch")} />
      ) : (
        <OutlineList
          label={t("markdown.outline")}
          count={visibleHeadings.length}
          activeIndex={activeHeadingIndex}
          activeKey={activeId}
          renderRow={(index, top) => {
            const entry = visibleHeadings[index]!;
            const heading = entry.item.raw;
            return (
              <HeadingRow
                key={heading.id}
                id={heading.id}
                text={heading.text}
                indent={entry.item.depth}
                top={top}
                index={index}
                active={heading.id === activeId}
                hasChildren={entry.hasChildren}
                collapsed={entry.collapsed}
                onToggleFold={toggleFold}
              />
            );
          }}
        />
      )}
    </div>
  );
}
