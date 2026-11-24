import { create } from "zustand";
import type { CodeSymbol } from "@/features/viewer/code/symbols";
import type { Heading } from "./markdown";

/**
 * Outline state shared by MarkdownViewer (publisher + active-heading tracker)
 * and OutlinePanel (consumer), plus the module-level scroll bridge they use to
 * talk to each other without threading refs through the shell.
 */

interface OutlineState {
  headings: Heading[];
  activeId: string | null;
  codeSymbols: Record<string, CodeSymbol[]>;
  setOutline: (headings: Heading[]) => void;
  setActiveId: (id: string | null) => void;
  setCodeSymbols: (tabId: string, symbols: CodeSymbol[]) => void;
  clearCodeSymbols: (tabId: string) => void;
  reset: () => void;
}

export const useOutlineStore = create<OutlineState>()((set) => ({
  headings: [],
  activeId: null,
  codeSymbols: {},
  setOutline: (headings) => set({ headings }),
  setCodeSymbols: (tabId, symbols) =>
    set((state) => ({ codeSymbols: { ...state.codeSymbols, [tabId]: symbols } })),
  clearCodeSymbols: (tabId) =>
    set((state) => {
      if (!(tabId in state.codeSymbols)) return state;
      const codeSymbols = { ...state.codeSymbols };
      delete codeSymbols[tabId];
      return { codeSymbols };
    }),
  setActiveId: (activeId) =>
    set((state) => (state.activeId === activeId ? state : { activeId })),
  reset: () => set({ headings: [], activeId: null, codeSymbols: {} }),
}));

export type HeadingScrollHandler = (id: string) => void;

export const SCROLL_TO_HEADING_EVENT = "lume:scroll-to-heading";

let scrollHandler: HeadingScrollHandler | null = null;
let pendingAnchor: string | null = null;

/** Registered by the mounted markdown viewer. */
export function registerHeadingScroll(handler: HeadingScrollHandler): () => void {
  scrollHandler = handler;
  return () => {
    if (scrollHandler === handler) scrollHandler = null;
  };
}

/** Called by the outline panel (and by generated heading links). */
export function scrollToHeading(id: string): void {
  if (!id) return;
  if (scrollHandler) {
    scrollHandler(id);
    return;
  }
  window.dispatchEvent(new CustomEvent(SCROLL_TO_HEADING_EVENT, { detail: { id } }));
}

/** Cross-document anchor: opened in Lume, scrolled once the next viewer mounts. */
export function setPendingAnchor(anchor: string | null): void {
  pendingAnchor = anchor;
}

export function consumePendingAnchor(): string | null {
  const value = pendingAnchor;
  pendingAnchor = null;
  return value;
}

export function resetOutline(): void {
  useOutlineStore.getState().reset();
}

/** Ask the viewer for a specific tab to reveal a code symbol line. */
export function requestCodeSymbolJump(tabId: string, line: number): void {
  window.dispatchEvent(
    new CustomEvent("lume:code-symbol-jump", { detail: { tabId, line } }),
  );
}