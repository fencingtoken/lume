import { useEffect } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useOutlineStore, type PdfOutlineEntry } from "@/features/viewer/markdown/outlineStore";

interface RawPdfOutlineNode {
  title?: string;
  dest?: string | unknown[] | null;
  items?: RawPdfOutlineNode[];
}

async function resolveDestPage(doc: PDFDocumentProxy, dest: string | unknown[] | null | undefined): Promise<number | null> {
  if (!dest) return null;
  try {
    const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit.length === 0) return null;
    const ref = explicit[0];
    if (typeof ref === "number") return Math.min(doc.numPages, Math.max(1, ref + 1));
    if (ref && typeof ref === "object") {
      const idx = await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
      return Math.min(doc.numPages, Math.max(1, idx + 1));
    }
  } catch {
    return null;
  }
  return null;
}

export function usePdfOutline(
  tabId: string,
  doc: PDFDocumentProxy | null,
  currentPage: number,
  goToPage: (page: number) => void,
): void {
  useEffect(() => {
    if (!doc) {
      useOutlineStore.getState().clearPdfOutline(tabId);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const raw = (await doc.getOutline()) as RawPdfOutlineNode[] | null;
        if (cancelled || !Array.isArray(raw) || raw.length === 0) {
          if (!cancelled) useOutlineStore.getState().setPdfOutline(tabId, []);
          return;
        }
        const entries: PdfOutlineEntry[] = [];
        let seq = 0;
        const walk = async (nodes: RawPdfOutlineNode[], depth: number) => {
          for (const node of nodes) {
            if (cancelled || entries.length >= 600) return;
            const title = (node.title ?? "").replace(/\s+/g, " ").trim();
            const page = await resolveDestPage(doc, node.dest);
            if (title && page !== null) {
              entries.push({
                id: "pdf-" + (++seq) + "-p" + page,
                title,
                pageNumber: page,
                depth: Math.min(5, depth),
              });
            }
            if (Array.isArray(node.items) && node.items.length > 0) {
              await walk(node.items, depth + 1);
            }
          }
        };
        await walk(raw, 0);
        if (!cancelled) {
          useOutlineStore.getState().setPdfOutline(tabId, entries);
        }
      } catch {
        if (!cancelled) useOutlineStore.getState().setPdfOutline(tabId, []);
      }
    })();
    return () => {
      cancelled = true;
      useOutlineStore.getState().clearPdfOutline(tabId);
    };
  }, [tabId, doc]);

  useEffect(() => {
    const entries = useOutlineStore.getState().pdfOutlines[tabId];
    if (!entries || entries.length === 0) return;
    let active: PdfOutlineEntry | null = null;
    for (const entry of entries) {
      if (entry.pageNumber <= currentPage) active = entry;
    }
    useOutlineStore.getState().setActivePdfId(tabId, (active ?? entries[0])?.id ?? null);
  }, [tabId, currentPage]);

  useEffect(() => {
    const onJump = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId: string; pageNumber: number }>).detail;
      if (detail?.tabId === tabId && typeof detail.pageNumber === "number") {
        goToPage(detail.pageNumber);
      }
    };
    window.addEventListener("lume:pdf-page-jump", onJump);
    return () => window.removeEventListener("lume:pdf-page-jump", onJump);
  }, [tabId, goToPage]);
}
