import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useAppStore } from "@/store/appStore";
import type { AppState } from "@/store/appState";
import { EASE, MOTION, flip, measureFlip, waitForAnimations, type FlipSnapshot } from "@/lib/motion";

/**
 * Tab-bar motion (docs/MOTION.md, "Tabs"). Every tab change is one store
 * update and one React commit; motion only catches up visually:
 *
 * - A store subscription runs synchronously inside the store update, before
 *   React re-renders, so it measures the bar exactly as the reader sees it
 *   ("first", running animations included) and clones tabs that are leaving.
 * - A layout effect after the commit inserts the leaving ghosts, FLIPs the
 *   neighbours, slides the active indicator or crossfades a kept label.
 *
 * Nothing here gates state: closeTab/activateTab/keepTab/reorderTab apply at
 * once, keyboard focus never waits, and reduced motion skips it all.
 */

const FLIP_ID = "lm-tab-flip";
const INDICATOR_ID = "lm-tab-indicator";

/** Ghosts and the indicator live in the track, but tests and code that look
 *  for tabs (.tabbar__tab, .tabbar__label, [data-tab-id], role=tab) must never
 *  find them, so the copied classes are renamed and identity attributes dropped. */
const GHOST_CLASSES: Array<[string, string]> = [
  ["tabbar__tab", "tabbar__ghost"],
  ["tabbar__label", "tabbar__ghost-label"],
  ["tabbar__close", "tabbar__ghost-close"],
  ["tabbar__dirty", "tabbar__ghost-dirty"],
  ["tabbar__split", "tabbar__ghost-split"],
];
const IDENTITY_ATTRS = ["data-tab-id", "role", "aria-selected", "aria-label", "title", "tabindex", "id"];

interface Pending {
  /** Bar ids before the change, joined; the indicator only slides when unchanged. */
  ids: string;
  flip: FlipSnapshot | null;
  ghosts: Array<{ node: HTMLElement; rect: DOMRect }>;
  indicatorFrom: DOMRect | null;
  keeps: Array<{ id: string; node: HTMLElement; rect: DOMRect }>;
}

export function tabElements(track: HTMLElement): HTMLElement[] {
  return Array.from(track.querySelectorAll<HTMLElement>(":scope > [data-tab-id]"));
}

function barIds(state: AppState): string[] {
  return state.tabs.filter((tab) => tab.workspaceId === state.activeWorkspaceId).map((tab) => tab.id);
}

function motionAllowed(reduced: boolean): boolean {
  return !reduced && typeof document !== "undefined" && document.visibilityState === "visible";
}

function stripIdentity(root: Element): void {
  for (const item of [root, ...Array.from(root.querySelectorAll("*"))]) {
    for (const [from, to] of GHOST_CLASSES) if (item.classList.contains(from)) item.classList.replace(from, to);
    for (const attr of IDENTITY_ATTRS) item.removeAttribute(attr);
  }
  root.setAttribute("aria-hidden", "true");
  (root as HTMLElement).inert = true;
}

/** Converts a viewport rect to the track's scrolled content coordinates. */
function toContent(track: HTMLElement, rect: DOMRect): { x: number; y: number } {
  const box = track.getBoundingClientRect();
  return {
    x: rect.left - box.left - track.clientLeft + track.scrollLeft,
    y: rect.top - box.top - track.clientTop + track.scrollTop,
  };
}

/** Elements whose old or new box is near the visible strip; the rest move unseen. */
function nearViewport(track: HTMLElement, elements: HTMLElement[], before: FlipSnapshot): HTMLElement[] {
  const box = track.getBoundingClientRect();
  const left = box.left - box.width * 0.25;
  const right = box.right + box.width * 0.25;
  return elements.filter((element) => {
    const first = before.get(element);
    const last = element.getBoundingClientRect();
    const seen = (rect: DOMRect) => rect.right >= left && rect.left <= right;
    return (first && seen(first)) || seen(last);
  });
}

function removeAfterExit(node: HTMLElement): void {
  void waitForAnimations(node, { timeoutMs: MOTION.tabExit }).then(() => node.remove());
}

/**
 * Captures "first" inside the store update (DOM still shows the old bar) and
 * plays the motion in a layout effect after the commit that applied it.
 */
export function useTabBarMotion(trackRef: RefObject<HTMLDivElement | null>, reduced: boolean): void {
  const pending = useRef<Pending | null>(null);
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const indicatorRun = useRef(0);

  useEffect(() => {
    return useAppStore.subscribe((state, prev) => {
      if (state.tabs === prev.tabs && state.activeTabId === prev.activeTabId && state.activeWorkspaceId === prev.activeWorkspaceId) return;
      const track = trackRef.current;
      if (!track || !motionAllowed(reducedRef.current) || state.activeWorkspaceId !== prev.activeWorkspaceId) {
        // A workspace switch replaces the whole bar: nothing to explain.
        pending.current = null;
        return;
      }
      const before = barIds(prev);
      const after = barIds(state);
      const next = pending.current ?? { ids: before.join("\n"), flip: null, ghosts: [], indicatorFrom: null, keeps: [] };
      const elements = tabElements(track);
      const byId = new Map(elements.map((element) => [element.dataset.tabId ?? "", element]));
      const orderChanged = before.join("\n") !== after.join("\n");
      if (orderChanged && !next.flip) next.flip = measureFlip(elements);
      if (orderChanged) {
        const kept = new Set(after);
        for (const id of before) {
          const element = byId.get(id);
          if (kept.has(id) || !element || next.ghosts.some((ghost) => ghost.node.dataset.ghostOf === id)) continue;
          const node = element.cloneNode(true) as HTMLElement;
          stripIdentity(node);
          node.dataset.ghostOf = id;
          next.ghosts.push({ node, rect: element.getBoundingClientRect() });
        }
      }
      if (state.activeTabId !== prev.activeTabId && !orderChanged && !next.indicatorFrom && prev.activeTabId) {
        const indicator = track.querySelector<HTMLElement>(":scope > .tabbar__indicator");
        const sliding = indicator?.getAnimations().some((animation) => animation.id === INDICATOR_ID);
        const from = sliding ? indicator : byId.get(prev.activeTabId);
        if (from && state.activeTabId && byId.has(state.activeTabId)) next.indicatorFrom = from.getBoundingClientRect();
      }
      if (state.tabs !== prev.tabs) {
        const wasPreview = new Set(prev.tabs.filter((tab) => tab.preview).map((tab) => tab.id));
        for (const tab of state.tabs) {
          if (tab.preview || !wasPreview.has(tab.id)) continue;
          const label = byId.get(tab.id)?.querySelector<HTMLElement>(".tabbar__label");
          if (!label || next.keeps.some((keep) => keep.id === tab.id)) continue;
          const node = label.cloneNode(true) as HTMLElement;
          node.className = "tabbar__label-ghost";
          node.setAttribute("aria-hidden", "true");
          next.keeps.push({ id: tab.id, node, rect: label.getBoundingClientRect() });
        }
      }
      pending.current = next.flip || next.ghosts.length || next.indicatorFrom || next.keeps.length ? next : null;
    });
  }, [trackRef]);

  useLayoutEffect(() => {
    const work = pending.current;
    const track = trackRef.current;
    if (!work || !track) return;
    pending.current = null;
    if (!motionAllowed(reducedRef.current)) return;
    const elements = tabElements(track);
    const ids = elements.map((element) => element.dataset.tabId ?? "").join("\n");
    const activeId = useAppStore.getState().activeTabId;
    const active = elements.find((element) => element.dataset.tabId === activeId) ?? null;
    const slide = Boolean(work.indicatorFrom && active && ids === work.ids);
    // Before any read: the old/new active backgrounds must switch without
    // their colour transition while the indicator carries the highlight.
    if (slide) track.classList.add("is-indicating");

    // Ghosts first: neighbours paint over them as they slide in.
    for (const ghost of work.ghosts) {
      const at = toContent(track, ghost.rect);
      Object.assign(ghost.node.style, {
        position: "absolute", left: at.x + "px", top: at.y + "px",
        width: ghost.rect.width + "px", height: ghost.rect.height + "px", margin: "0",
      });
      track.insertBefore(ghost.node, track.firstChild);
      // Fast-start curve: the copy is mostly gone before neighbours cover it.
      ghost.node.animate([{ opacity: 1, scale: "1" }, { opacity: 0, scale: "0.96" }], {
        duration: MOTION.tabExit, easing: EASE.standard, fill: "forwards",
      });
      removeAfterExit(ghost.node);
    }

    if (work.flip) {
      flip(nearViewport(track, elements, work.flip), work.flip, { duration: MOTION.tabSlide, id: FLIP_ID, reduced: false });
    }

    if (slide && active && work.indicatorFrom) slideIndicator(track, active, work.indicatorFrom, ++indicatorRun.current, indicatorRun);

    for (const keep of work.keeps) {
      const tab = elements.find((element) => element.dataset.tabId === keep.id);
      const label = tab?.querySelector<HTMLElement>(".tabbar__label");
      if (!tab || !label) continue;
      const tabBox = tab.getBoundingClientRect();
      Object.assign(keep.node.style, {
        left: keep.rect.left - tabBox.left - tab.clientLeft + "px",
        top: keep.rect.top - tabBox.top - tab.clientTop + "px",
        width: keep.rect.width + "px", height: keep.rect.height + "px",
      });
      tab.appendChild(keep.node);
      keep.node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: MOTION.tabExit, easing: EASE.exit, fill: "forwards" });
      label.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MOTION.tabKeep, easing: EASE.standard });
      removeAfterExit(keep.node);
    }
  });
}


/** One indicator element per bar, created on demand, hidden at rest: the
 *  active tab paints its own highlight except while the indicator travels. */
function slideIndicator(
  track: HTMLElement,
  active: HTMLElement,
  from: DOMRect,
  run: number,
  latest: { current: number },
): void {
  let indicator = track.querySelector<HTMLElement>(":scope > .tabbar__indicator");
  if (!indicator) {
    indicator = document.createElement("div");
    indicator.className = "tabbar__indicator";
    indicator.setAttribute("aria-hidden", "true");
    track.insertBefore(indicator, track.firstChild);
  }
  for (const animation of indicator.getAnimations()) if (animation.id === INDICATOR_ID) animation.cancel();
  const start = toContent(track, from);
  // Layout geometry (offset*), not the box: a pressed tab is scaled.
  const to = { x: active.offsetLeft, y: active.offsetTop, w: active.offsetWidth, h: active.offsetHeight };
  Object.assign(indicator.style, {
    display: "block", left: to.x + "px", top: to.y + "px", width: to.w + "px", height: to.h + "px",
  });
  indicator.animate(
    [
      { translate: start.x - to.x + "px " + (start.y - to.y) + "px", width: from.width + "px" },
      { translate: "0px 0px", width: to.w + "px" },
    ],
    { duration: MOTION.tabIndicator, easing: EASE.emphasized, id: INDICATOR_ID },
  );
  const node = indicator;
  void waitForAnimations(node, { timeoutMs: MOTION.tabIndicator }).then(() => {
    if (latest.current !== run) return;
    // Hand the highlight back without replaying the tab's colour transition.
    const current = track.querySelector<HTMLElement>(":scope > .tabbar__tab.is-active");
    if (current) current.style.transition = "none";
    track.classList.remove("is-indicating");
    node.style.display = "none";
    if (current) {
      void current.offsetWidth;
      current.style.transition = "";
    }
  });
}

interface Slot {
  id: string;
  element: HTMLElement;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Edge band (px) that starts the strip auto-scroll while a tab is dragged. */
const DRAG_SCROLL_ZONE = 40;
/** Strip distance the auto-scroll adds per frame at the edge. */
const DRAG_SCROLL_STEP = 18;

/**
 * Pointer-driven drag reorder. One gesture has two jobs:
 *
 * - "Make way": the other tabs slide to where they would sit if the dragged
 *   tab were dropped at the hovered index. Positions come from a flex-flow
 *   simulation over the layout boxes measured at drag start, so it works for
 *   one scrolling row and for wrapped rows. Only the individual `translate`
 *   property moves (CSS transition under .is-reordering); the store changes
 *   once, on drop, and the commit's FLIP settles from what is on screen.
 * - Follow: the dragged tab is translated with the pointer itself (no
 *   transition), in the strip's scrolled content coordinates, so edge
 *   auto-scrolling keeps it under the pointer while the strip moves.
 *
 * The strip's geometry is measured once: nothing about the bar changes during
 * a gesture, and re-reading it on every pointermove/auto-scroll frame would
 * force a layout after the make-way transforms were just written.
 */
export class TabDragSession {
  readonly id: string;
  readonly from: number;
  target: number;
  private readonly slots: Slot[];
  private readonly gap: number;
  private readonly rowGap: number;
  private readonly limit: number;
  private readonly wrap: boolean;
  private readonly source: Slot | undefined;
  private readonly startX: number;
  private readonly startY: number;
  private readonly startScrollLeft: number;
  private readonly startScrollTop: number;
  private readonly left: number;
  private readonly top: number;
  private readonly right: number;
  private readonly clientLeft: number;
  private readonly clientTop: number;
  private readonly maxScrollLeft: number;
  private followValue = "";

  constructor(
    private readonly track: HTMLElement,
    id: string,
    wrap: boolean,
    private readonly animate: boolean,
    startX = 0,
    startY = 0,
  ) {
    this.id = id;
    this.wrap = wrap;
    this.startX = startX;
    this.startY = startY;
    this.slots = tabElements(track).map((element) => ({
      id: element.dataset.tabId ?? "",
      element,
      x: element.offsetLeft,
      y: element.offsetTop,
      w: element.offsetWidth,
      h: element.offsetHeight,
    }));
    this.from = this.slots.findIndex((slot) => slot.id === id);
    this.target = this.from;
    const style = getComputedStyle(track);
    this.gap = parseFloat(style.columnGap) || 0;
    this.rowGap = parseFloat(style.rowGap) || 0;
    this.limit = wrap ? track.clientWidth - (parseFloat(style.paddingRight) || 0) : Number.POSITIVE_INFINITY;
    const box = track.getBoundingClientRect();
    this.left = box.left;
    this.top = box.top;
    this.right = box.right;
    this.clientLeft = track.clientLeft;
    this.clientTop = track.clientTop;
    this.startScrollLeft = track.scrollLeft;
    this.startScrollTop = track.scrollTop;
    this.maxScrollLeft = Math.max(0, track.scrollWidth - track.clientWidth);
    this.source = this.slots.find((slot) => slot.id === id);
    if (animate) track.classList.add("is-reordering");
  }

  /** Hovered index in the list without the dragged tab (reorderTab's toIndex). */
  update(clientX: number, clientY: number): number {
    if (this.from < 0) return this.target;
    const x = clientX - this.left - this.clientLeft + this.track.scrollLeft;
    const y = clientY - this.top - this.clientTop + this.track.scrollTop;
    let target = 0;
    for (const slot of this.slots) {
      if (slot.id === this.id) continue;
      const below = y > slot.y + slot.h + this.rowGap / 2;
      const sameRow = y >= slot.y - this.rowGap / 2;
      if (below || (sameRow && x > slot.x + slot.w / 2)) target++;
    }
    if (target !== this.target) {
      this.target = target;
      if (this.animate) this.apply();
    }
    this.followPointer(clientX, clientY);
    return target;
  }

  /**
   * Scrolls the strip while the pointer is held near either end. The caller
   * drives this from a rAF loop, so a still pointer keeps scrolling. A wrapped
   * bar has no strip to scroll. Returns whether a scroll was requested.
   */
  autoscroll(clientX: number, reduced: boolean): boolean {
    if (this.wrap || this.maxScrollLeft <= 0) return false;
    let direction = 0;
    if (clientX < this.left + DRAG_SCROLL_ZONE) direction = -1;
    else if (clientX > this.right - DRAG_SCROLL_ZONE) direction = 1;
    if (!direction) return false;
    const target = this.track.scrollLeft + direction * DRAG_SCROLL_STEP;
    if (target < 0 || target > this.maxScrollLeft) return false;
    glideScroll(this.track, target, reduced);
    return true;
  }

  /** Moves the dragged tab with the pointer, in the strip's scrolled content. */
  private followPointer(clientX: number, clientY: number): void {
    const source = this.source;
    if (!source) return;
    const dx = clientX - this.startX + (this.track.scrollLeft - this.startScrollLeft);
    const dy = this.wrap ? clientY - this.startY + (this.track.scrollTop - this.startScrollTop) : 0;
    const value = Math.round(dx) + "px " + Math.round(dy) + "px";
    if (value === this.followValue) return;
    this.followValue = value;
    source.element.style.translate = value;
  }

  private apply(): void {
    const others = this.slots.filter((slot) => slot.id !== this.id);
    const order = [...others.slice(0, this.target), this.slots[this.from], ...others.slice(this.target)];
    const originX = this.slots[0].x;
    const originY = this.slots[0].y;
    let x = originX;
    let row = 0;
    for (const slot of order) {
      if (x > originX && x + slot.w > this.limit + 0.5) {
        row++;
        x = originX;
      }
      // The dragged tab is positioned by followPointer; the flex-flow
      // simulation still accounts for its width when placing the others.
      if (slot.id !== this.id) {
        const dx = x - slot.x;
        const dy = originY + row * (slot.h + this.rowGap) - slot.y;
        slot.element.style.translate = Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 ? "" : dx + "px " + dy + "px";
      }
      x += slot.w + this.gap;
    }
  }

  /**
   * Ends the gesture. `instant` drops the offsets without a transition (the
   * reorder commit FLIPs from the measured on-screen boxes); otherwise the
   * tabs slide back to their own slots, the dragged one included.
   */
  end(instant: boolean): void {
    stopGlide(this.track);
    const elements = this.slots.map((slot) => slot.element);
    this.followValue = "";
    // Ending the gesture hands the dragged tab its own translate transition
    // back (only .is-dragging excludes it, see tabs.css). Flush the class
    // change first: a transition whose transition-property is restored in the
    // same style update as the property change does not start.
    this.track.classList.remove("is-dragging");
    void this.track.offsetWidth;
    if (instant || !this.animate) {
      for (const element of elements) {
        element.style.transition = "none";
        element.style.translate = "";
      }
      this.track.classList.remove("is-reordering");
      void this.track.offsetWidth;
      for (const element of elements) element.style.transition = "";
      return;
    }
    // Cancelled: clearing the offsets now animates every tab home, the
    // dragged one included, with the make-way transition.
    for (const element of elements) element.style.translate = "";
    const track = this.track;
    void waitForAnimations(track, { subtree: true, timeoutMs: MOTION.tabSlide }).then(() => {
      if (!track.querySelector(":scope > [data-tab-id][style*='translate']")) track.classList.remove("is-reordering");
    });
  }
}


const glides = new WeakMap<HTMLElement, number>();

/**
 * Scrolls the track to `left` in MOTION.tabSlide. Native smooth scrolling
 * took ~700ms for a 30-tab strip, so this is a bounded rAF tween instead: a
 * target more than one strip-width away is cut to one strip-width first, so
 * the glide only shows direction. A wheel scroll or the next call cancels it.
 */
export function glideScroll(track: HTMLElement, left: number, reduced: boolean): void {
  const running = glides.get(track);
  if (running) cancelAnimationFrame(running);
  glides.delete(track);
  const max = Math.max(0, track.scrollWidth - track.clientWidth);
  const end = Math.max(0, Math.min(max, left));
  if (reduced || document.visibilityState !== "visible") {
    track.scrollLeft = end;
    return;
  }
  const span = track.clientWidth;
  const start = Math.max(end - span, Math.min(end + span, track.scrollLeft));
  if (Math.abs(end - start) < 1) {
    track.scrollLeft = end;
    return;
  }
  track.scrollLeft = start;
  const began = performance.now();
  const step = (now: number) => {
    const progress = Math.min(1, (now - began) / MOTION.tabSlide);
    // Ease-out cubic, close to EASE.emphasized: fast start, soft landing.
    track.scrollLeft = start + (end - start) * (1 - Math.pow(1 - progress, 3));
    if (progress < 1) glides.set(track, requestAnimationFrame(step));
    else glides.delete(track);
  };
  glides.set(track, requestAnimationFrame(step));
}

export function stopGlide(track: HTMLElement): void {
  const running = glides.get(track);
  if (running) cancelAnimationFrame(running);
  glides.delete(track);
}