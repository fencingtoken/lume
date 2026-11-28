import { create } from "zustand";
import type { CodeSymbol } from "@/features/codeintel/symbols";
import type { Heading } from "./markdown";

export interface PdfOutlineEntry {
  id: string;
  title: string;
  pageNumber: number;
  depth: number;
}

interface OutlineState {
  headings: Heading[];
  activeId: string | null;
  codeSymbols: Record<string, CodeSymbol[]>;
  activeSymbolIds: Record<string, string | null>;
  pdfOutlines: Record<string, PdfOutlineEntry[]>;
  activePdfIds: Record<string, string | null>;
  setOutline: (headings: Heading[]) => void;
  setActiveId: (id: string | null) => void;
  setCodeSymbols: (tabId: string, symbols: CodeSymbol[]) => void;
  setActiveSymbolId: (tabId: string, symbolId: string | null) => void;
  clearCodeSymbols: (tabId: string) => void;
  setPdfOutline: (tabId: string, entries: PdfOutlineEntry[]) => void;
  setActivePdfId: (tabId: string, id: string | null) => void;
  clearPdfOutline: (tabId: string) => void;
  reset: () => void;
}

export const useOutlineStore = create<OutlineState>()((set) => ({
  headings: [],
  activeId: null,
  codeSymbols: {},
  activeSymbolIds: {},
  pdfOutlines: {},
  activePdfIds: {},
  setOutline: (headings) => set({ headings }),
  setCodeSymbols: (tabId, symbols) =>
    set((state) => ({ codeSymbols: { ...state.codeSymbols, [tabId]: symbols } })),
  setActiveSymbolId: (tabId, symbolId) =>
    set((state) =>
      state.activeSymbolIds[tabId] === symbolId
        ? state
        : { activeSymbolIds: { ...state.activeSymbolIds, [tabId]: symbolId } },
    ),
  clearCodeSymbols: (tabId) =>
    set((state) => {
      if (!(tabId in state.codeSymbols) && !(tabId in state.activeSymbolIds)) return state;
      const codeSymbols = { ...state.codeSymbols };
      const activeSymbolIds = { ...state.activeSymbolIds };
      delete codeSymbols[tabId];
      delete activeSymbolIds[tabId];
      return { codeSymbols, activeSymbolIds };
    }),
  setPdfOutline: (tabId, entries) =>
    set((state) => ({ pdfOutlines: { ...state.pdfOutlines, [tabId]: entries } })),
  setActivePdfId: (tabId, id) =>
    set((state) =>
      state.activePdfIds[tabId] === id
        ? state
        : { activePdfIds: { ...state.activePdfIds, [tabId]: id } },
    ),
  clearPdfOutline: (tabId) =>
    set((state) => {
      if (!(tabId in state.pdfOutlines) && !(tabId in state.activePdfIds)) return state;
      const pdfOutlines = { ...state.pdfOutlines };
      const activePdfIds = { ...state.activePdfIds };
      delete pdfOutlines[tabId];
      delete activePdfIds[tabId];
      return { pdfOutlines, activePdfIds };
    }),
  setActiveId: (activeId) =>
    set((state) => (state.activeId === activeId ? state : { activeId })),
  reset: () =>
    set({
      headings: [],
      activeId: null,
      codeSymbols: {},
      activeSymbolIds: {},
      pdfOutlines: {},
      activePdfIds: {},
    }),
}));

export type HeadingScrollHandler = (id: string) => void;

export const SCROLL_TO_HEADING_EVENT = "lume:scroll-to-heading";

let scrollHandler: HeadingScrollHandler | null = null;
let pendingAnchor: { anchor: string; path: string | null } | null = null;
const pendingAnchorListeners = new Set<(path: string | null) => void>();

/** Registered by the mounted markdown / notebook viewer. */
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

export function setPendingAnchor(anchor: string | null, path: string | null = null): void {
  pendingAnchor = anchor ? { anchor, path } : null;
  for (const listener of Array.from(pendingAnchorListeners)) listener(path);
}

export function consumePendingAnchor(path?: string): string | null {
  const value = pendingAnchor;
  if (!value) return null;
  if (path !== undefined && value.path !== null && value.path !== path) return null;
  pendingAnchor = null;
  return value.anchor;
}

export function subscribePendingAnchor(listener: (path: string | null) => void): () => void {
  pendingAnchorListeners.add(listener);
  return () => {
    pendingAnchorListeners.delete(listener);
  };
}

export function resetOutline(): void {
  const state = useOutlineStore.getState();
  if (state.headings.length === 0 && state.activeId === null) return;
  useOutlineStore.setState({ headings: [], activeId: null });
}

export function requestCodeSymbolJump(tabId: string, line: number): void {
  window.dispatchEvent(
    new CustomEvent("lume:code-symbol-jump", { detail: { tabId, line } }),
  );
}

export function requestPdfPageJump(tabId: string, pageNumber: number): void {
  window.dispatchEvent(
    new CustomEvent("lume:pdf-page-jump", { detail: { tabId, pageNumber } }),
  );
}
