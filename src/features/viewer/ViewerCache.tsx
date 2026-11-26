import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import type { Tab, Workspace } from "@/types";
import { viewerKindForPath } from "@/lib/language";
import { setMotionPaused } from "@/lib/motion";
import { ViewerPane } from "./ViewerPane";
import "./viewerCache.css";

/**
 * Recently used text viewers that stay mounted (visible or hidden) so a tab
 * switch never re-reads a file, rebuilds CodeMirror or re-renders Markdown.
 *
 * Four is the sweet spot for a reading app: the visible primary + secondary
 * panes plus the two documents a reader most likely toggles between. Everything
 * else is still one mount away, and evicted viewers flush their drafts on
 * unmount exactly as before.
 */
export const TEXT_VIEWER_CACHE_MAX = 4;

/** Scroll surfaces inside a text viewer (code, Markdown, JSON tree). */
const SCROLL_SELECTOR = ".cm-scroller, .md-scroll, .code-json-tree__body";

const TAB_SEPARATOR = "\u0000";

/** A tab that belongs in the cache: a code or Markdown file (JSON included). */
export function isTextViewerTab(tab: Tab | null | undefined): tab is Tab {
  if (!tab || tab.target.kind !== "file") return false;
  const kind = viewerKindForPath(tab.target.path);
  return kind === "code" || kind === "markdown";
}

interface TextViewerCacheOptions {
  tabs: Tab[];
  activeTabId: string | null;
  secondaryTabId: string | null;
  workspaceId: string | null;
}

export interface TextViewerCache {
  /** Mounted tab ids, most recently used first (visible panes included). */
  ids: string[];
  /** Latest Tab per mounted id; layers read from here every render. */
  tabsById: Map<string, Tab>;
  /** Cached tab that owns the primary slot (null when it renders normally). */
  primaryId: string | null;
  /** Cached tab that owns the secondary slot (never the primary id). */
  secondaryId: string | null;
}

/**
 * Pure LRU pass: visible/touched tabs move to the front, dead or foreign tabs
 * drop out, and the cap only trims from the oldest hidden entry. Idempotent so
 * StrictMode's double render and the state-sync effect cannot drift.
 */
function reconcileCache(
  previous: string[],
  touched: string[],
  tabsById: Map<string, Tab>,
  workspaceId: string | null,
): string[] {
  const result: string[] = [];
  const add = (id: string | null | undefined) => {
    if (!id || result.includes(id)) return;
    const tab = tabsById.get(id);
    if (!tab || tab.workspaceId !== workspaceId || !isTextViewerTab(tab)) return;
    result.push(id);
  };
  for (const id of touched) add(id);
  for (const id of previous) add(id);
  if (result.length > TEXT_VIEWER_CACHE_MAX) result.length = TEXT_VIEWER_CACHE_MAX;
  return result;
}

function sameOrder(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

/**
 * Keeps the LRU order for the mounted text viewers. The returned `ids` are
 * computed synchronously during render (so the newly active tab is mounted on
 * the very next frame), while the stored order is synced in an effect for the
 * following renders. Closing a tab, switching workspace or losing a target
 * removes the entry immediately.
 */
export function useTextViewerCache({
  tabs,
  activeTabId,
  secondaryTabId,
  workspaceId,
}: TextViewerCacheOptions): TextViewerCache {
  const tabsById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab])), [tabs]);
  const activeTab = activeTabId ? tabsById.get(activeTabId) : undefined;
  const secondaryTab =
    secondaryTabId && secondaryTabId !== activeTabId ? tabsById.get(secondaryTabId) : undefined;
  const cacheable = (tab: Tab | undefined) =>
    Boolean(tab && tab.workspaceId === workspaceId && isTextViewerTab(tab));
  const primaryId = cacheable(activeTab) ? activeTab!.id : null;
  const secondaryId =
    cacheable(secondaryTab) && secondaryTab!.id !== primaryId ? secondaryTab!.id : null;
  // The active/secondary tabs always touch the LRU, evicted or not.
  const touchedKey = [primaryId ?? "", secondaryId ?? ""].join(TAB_SEPARATOR);

  const [order, setOrder] = useState<string[]>([]);
  const next = useMemo(() => {
    const touched = touchedKey.split(TAB_SEPARATOR).filter(Boolean);
    return reconcileCache(order, touched, tabsById, workspaceId);
    // touchedKey already encodes both ids; tabsById/workspaceId cover existence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, touchedKey, tabsById, workspaceId]);

  useEffect(() => {
    setOrder((current) => (sameOrder(current, next) ? current : next));
  }, [next]);

  return { ids: next, tabsById, primaryId, secondaryId };
}

interface LayerSlot {
  /** Element of the pane slot the layer should occupy, or null when hidden. */
  host: HTMLDivElement | null;
  /** Hidden layers park in the zero-size pool inside the viewer stage. */
  pool: HTMLDivElement | null;
}

export interface CachedViewerLayerProps extends LayerSlot {
  tab: Tab;
  workspace: Workspace;
  /** Focused-pane flag passed through to the viewer (outline registration). */
  active: boolean;
}

interface ScrollSnapshot {
  element: HTMLElement;
  top: number;
}

/**
 * Follows the scroll offsets inside a layer as they change, so hiding the layer
 * needs no geometry read. Reading scrollTop in the hide pass forced a layout in
 * the middle of the commit, between the incoming layer's DOM writes and the
 * tab bar's, on every cached tab switch.
 */
function trackScroll(container: HTMLElement): Map<HTMLElement, number> {
  const offsets = new Map<HTMLElement, number>();
  container.addEventListener(
    "scroll",
    (event) => {
      const element = event.target;
      if (!(element instanceof HTMLElement) || !element.matches(SCROLL_SELECTOR)) return;
      // Hidden layers are display: none; their offsets must not be clobbered.
      if (container.dataset.visible === "false") return;
      offsets.set(element, element.scrollTop);
    },
    { capture: true, passive: true },
  );
  return offsets;
}

/** The scroll offsets of a viewer as its layer is hidden (no DOM reads). */
function captureScroll(offsets: Map<HTMLElement, number>): ScrollSnapshot[] {
  const snapshot: ScrollSnapshot[] = [];
  for (const [element, top] of offsets) {
    if (!element.isConnected) offsets.delete(element);
    else if (top > 0) snapshot.push({ element, top });
  }
  return snapshot;
}

/**
 * Browsers keep a `display: none` element's scroll offset, but a hidden
 * CodeMirror can still measure 0 and collapse its viewport. Re-applying the
 * offset over two frames makes the restore robust without touching state.
 * The first pass runs in the next animation frame, which still precedes the
 * first paint of the shown layer, and reads every offset before writing any.
 */
function restoreScroll(snapshot: ScrollSnapshot[]): void {
  if (snapshot.length === 0) return;
  const apply = () => {
    const live = snapshot.filter((entry) => entry.element.isConnected);
    const drift = live.filter((entry) => Math.abs(entry.element.scrollTop - entry.top) > 1);
    for (const entry of drift) entry.element.scrollTop = entry.top;
  };
  requestAnimationFrame(() => {
    apply();
    requestAnimationFrame(apply);
  });
}

/**
 * One cached text viewer. Its DOM container is created imperatively so React
 * never remounts the viewer when the layer moves between a pane and the hidden
 * pool — only the container's position changes. The instance itself stays
 * keyed by tab id + reloadToken, so an external reload still remounts it.
 */
export const CachedViewerLayer = memo(function CachedViewerLayer({
  tab,
  workspace,
  active,
  host,
  pool,
}: CachedViewerLayerProps): ReactElement {
  const [container] = useState<HTMLDivElement>(() => {
    const element = document.createElement("div");
    element.className = "viewer-cache__layer";
    element.setAttribute("data-viewer-cache-layer", "true");
    return element;
  });
  const [offsets] = useState(() => trackScroll(container));
  const visibleRef = useRef(false);
  const scrollRef = useRef<ScrollSnapshot[]>([]);

  useLayoutEffect(() => {
    const target = host ?? pool;
    if (!target) return;
    const wasVisible = visibleRef.current;
    const visible = host !== null;
    if (wasVisible && !visible) scrollRef.current = captureScroll(offsets);
    // Hide before moving: a zero-size pool would otherwise clamp scrollTop.
    if (!visible) container.style.display = "none";
    if (container.parentNode !== target) target.appendChild(container);
    if (visible) {
      container.style.display = "";
      container.removeAttribute("inert");
      container.removeAttribute("aria-hidden");
    } else {
      container.setAttribute("inert", "");
      container.setAttribute("aria-hidden", "true");
    }
    container.dataset.visible = visible ? "true" : "false";
    // Parked layers keep no loops running (spinners, skeleton shimmer).
    setMotionPaused(container, !visible);
    container.dataset.cacheTab = tab.id;
    container.dataset.cacheToken = String(tab.reloadToken ?? 0);
    visibleRef.current = visible;
    if (visible && !wasVisible) restoreScroll(scrollRef.current);
  }, [container, offsets, host, pool, tab.id, tab.reloadToken]);

  // The container is not a React child, so React cannot remove it for us.
  useLayoutEffect(() => {
    return () => {
      container.remove();
    };
  }, [container]);

  const token = tab.reloadToken ?? 0;
  return createPortal(
    <ViewerPane key={tab.id + ":" + token} tab={tab} workspace={workspace} active={active} />,
    container,
  );
});
