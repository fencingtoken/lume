import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { ListTree } from "lucide-react";
import { focusedTabIdOf, useAppStore } from "@/store/appStore";
import { isMarkdownPath } from "@/lib/language";
import { UI_TEXT_SIZE_EVENT } from "@/lib/uiTextSize";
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
} from "@/features/codeintel/symbols";
import { SYMBOL_KIND_ICON } from "@/features/viewer/code/definitionKinds";
import {
  renderIndices,
  scrollWindow,
  windowCovers,
  type RowWindow,
} from "@/features/explorer/virtualRows";
import { DEFAULT_PITCH, listHeight, parsePitch, revealScrollTop } from "./outlineRows";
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

// Rows take primitives only, so memo skips every row whose text, depth,
// position and highlight did not change: a heading move repaints two rows,
// and a file switch keeps rows whose ids match.

interface HeadingRowProps {
  id: string;
  text: string;
  indent: number;
  top: number;
  index: number;
  active: boolean;
}

const HeadingRow = memo(function HeadingRow({ id, text, indent, top, index, active }: HeadingRowProps) {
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
      <span className="outline__marker" aria-hidden="true" />
      <span className="outline__text">{text}</span>
    </button>
  );
});

interface SymbolRowProps {
  tabId: string;
  name: string;
  detail: string;
  kind: CodeSymbolKind;
  kindLabel: string;
  line: number;
  depth: number;
  top: number;
  index: number;
}

const SymbolRow = memo(function SymbolRow({ tabId, name, detail, kind, kindLabel, line, depth, top, index }: SymbolRowProps) {
  const SymbolIcon = SYMBOL_KIND_ICON[kind];
  const label = detail ? name + " " + detail : name;
  return (
    <button
      type="button"
      className="outline__item outline__item--symbol"
      style={indentStyle(top, depth)}
      title={label + " · " + kindLabel}
      data-index={index}
      onClick={() => requestCodeSymbolJump(tabId, line)}
    >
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

interface OutlineListProps {
  label: string;
  count: number;
  /** Row the reader is at (Markdown heading); -1 for none. */
  activeIndex: number;
  /** Changes when the highlighted row changes; the list follows it. */
  activeKey: string | null;
  renderRow: (index: number, top: number) => ReactNode;
}

interface Viewport {
  scrollTop: number;
  height: number;
  /** The list's top padding: row 0 starts here in the scroller. */
  offset: number;
}

/**
 * Virtualized outline rows (the explorer tree's window logic): only the rows
 * on screen plus about two screens either side are in the DOM, positioned at
 * index x --outline-row-h inside a spacer of the full height. The viewport is
 * cached from scroll and resize callbacks, so following the active heading
 * never reads layout; the one scroll write happens in a frame callback.
 */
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
  // The focused row and its neighbours stay rendered while scrolled away, so
  // Tab and Shift+Tab still reach the next and previous rows (the browser
  // scrolls each newly focused row into view, which moves the window).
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
    // Style and layout are fresh inside resize-observer callbacks; reading
    // them here costs nothing extra.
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
    // The interface text size setting changes --outline-row-h without a resize.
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

  // A different list (file switch) can be shorter: the browser clamps the
  // scroll offset, so clamp the cached one too and refill the window.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view.height <= 0) return;
    const max = Math.max(0, view.offset + listHeight(count, pitchRef.current) + 20 - view.height);
    if (view.scrollTop > max) view.scrollTop = max;
    moveWindow(0, false);
  }, [count, moveWindow]);

  // Follow the active heading: read the cached viewport, then write
  // scrollTop once, in a frame callback (no scrollIntoView, which lays out
  // the whole page).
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

export function OutlinePanel() {
  const t = useT();
  const tabs = useAppStore((state) => state.tabs);
  // The outline follows the focused split pane, not always the primary one.
  const focusedTabId = useAppStore((state) => focusedTabIdOf(state));
  const headings = useOutlineStore((state) => state.headings);
  const activeId = useOutlineStore((state) => state.activeId);
  const codeSymbolsByTab = useOutlineStore((state) => state.codeSymbols);

  const activeTab = tabs.find((tab) => tab.id === focusedTabId) ?? null;
  const activePath = activeTab?.target.kind === "file" ? activeTab.target.path : null;
  const isMarkdown = activePath !== null && isMarkdownPath(activePath);
  const codeSymbols = activeTab ? codeSymbolsByTab[activeTab.id] ?? [] : [];
  const isCodeFile = activePath !== null && isCodeSymbolPath(activePath);
  const tabId = activeTab?.id ?? "";

  const minLevel = useMemo(() => {
    if (headings.length === 0) return 1;
    return headings.reduce((min, heading) => Math.min(min, heading.level), 6);
  }, [headings]);

  const activeIndex = useMemo(
    () => (activeId ? headings.findIndex((heading) => heading.id === activeId) : -1),
    [headings, activeId],
  );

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
          <OutlineList
            label={t("code.symbols")}
            count={codeSymbols.length}
            activeIndex={-1}
            activeKey={null}
            renderRow={(index, top) => {
              const symbol = codeSymbols[index];
              return (
                <SymbolRow
                  key={symbol.id}
                  tabId={tabId}
                  name={symbol.name}
                  detail={symbol.detail ?? ""}
                  kind={symbol.kind}
                  kindLabel={t(SYMBOL_KIND_KEY[symbol.kind])}
                  line={symbol.line}
                  depth={symbol.depth}
                  top={top}
                  index={index}
                />
              );
            }}
          />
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
        <OutlineList
          label={t("markdown.outline")}
          count={headings.length}
          activeIndex={activeIndex}
          activeKey={activeId}
          renderRow={(index, top) => {
            const heading = headings[index];
            return (
              <HeadingRow
                key={heading.id}
                id={heading.id}
                text={heading.text}
                indent={Math.max(0, heading.level - minLevel)}
                top={top}
                index={index}
                active={heading.id === activeId}
              />
            );
          }}
        />
      )}
    </div>
  );
}
