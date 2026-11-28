import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { FindQueryOptions } from "@/ui/FloatingFindCard";
import { findTextMatches } from "../shared/domFind";

export interface PdfHitRect {
  /** Normalized [0..1] coordinates relative to page width and height. */
  left: number;
  top: number;
  width: number;
  height: number;
  active: boolean;
}

interface PageTextItemSpan {
  start: number;
  end: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PageTextEntry {
  text: string;
  spans: PageTextItemSpan[];
}

interface PdfMatchHit {
  pageNumber: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

const PDF_MATCH_CAP = 1000;

async function extractPageEntry(doc: PDFDocumentProxy, pageNumber: number): Promise<PageTextEntry> {
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const pageWidth = Math.max(1, viewport.width);
  const pageHeight = Math.max(1, viewport.height);
  const content = await page.getTextContent();
  const spans: PageTextItemSpan[] = [];
  const parts: string[] = [];
  let cursor = 0;

  for (const rawItem of content.items) {
    if (!rawItem || typeof rawItem !== "object" || !("str" in rawItem)) continue;
    const item = rawItem as {
      str: string;
      transform?: number[];
      width?: number;
      height?: number;
      hasEOL?: boolean;
    };
    const str = item.str ?? "";
    if (str.length > 0) {
      const tx = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
      const fontHeight = Math.max(8, item.height || Math.hypot(tx[2] ?? 0, tx[3] ?? 12));
      const itemWidth = Math.max(fontHeight * 0.4, item.width ?? str.length * fontHeight * 0.5);
      // Convert PDF bottom-left baseline coordinates to viewport top-left CSS coordinates.
      const [vx, vy] = viewport.convertToViewportPoint(tx[4] ?? 0, tx[5] ?? 0);
      const top = Math.max(0, Math.min(1, (vy - fontHeight * 0.85) / pageHeight));
      const left = Math.max(0, Math.min(1, vx / pageWidth));
      const width = Math.max(0.004, Math.min(1 - left, itemWidth / pageWidth));
      const height = Math.max(0.008, Math.min(1 - top, (fontHeight * 1.15) / pageHeight));
      const start = cursor;
      cursor += str.length;
      spans.push({ start, end: cursor, left, top, width, height });
      parts.push(str);
    }
    if (item.hasEOL) {
      parts.push("\n");
      cursor += 1;
    }
  }
  return { text: parts.join(""), spans };
}

function hitBoxForSpan(spans: PageTextItemSpan[], start: number, end: number) {
  let minLeft = 1;
  let minTop = 1;
  let maxRight = 0;
  let maxBottom = 0;
  let matched = false;

  for (const span of spans) {
    if (span.end <= start) continue;
    if (span.start >= end) break;
    const len = Math.max(1, span.end - span.start);
    const subStart = Math.max(0, start - span.start) / len;
    const subEnd = Math.min(len, end - span.start) / len;
    const left = span.left + span.width * subStart;
    const right = span.left + span.width * subEnd;
    minLeft = Math.min(minLeft, left);
    minTop = Math.min(minTop, span.top);
    maxRight = Math.max(maxRight, right);
    maxBottom = Math.max(maxBottom, span.top + span.height);
    matched = true;
  }
  if (!matched) return { left: 0.1, top: 0.1, width: 0.2, height: 0.02 };
  return {
    left: minLeft,
    top: minTop,
    width: Math.max(0.006, maxRight - minLeft),
    height: Math.max(0.01, maxBottom - minTop),
  };
}

export function usePdfFind(
  doc: PDFDocumentProxy | null,
  stageRef: RefObject<HTMLDivElement | null>,
  pageNodes: RefObject<Map<number, HTMLDivElement>>,
) {
  const [open, setOpen] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<FindQueryOptions>({
    caseSensitive: false,
    wholeWord: false,
    regexp: false,
  });
  const [hits, setHits] = useState<PdfMatchHit[]>([]);
  const [capped, setCapped] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [index, setIndex] = useState(0);
  const cacheRef = useRef<{ doc: PDFDocumentProxy | null; pages: Map<number, PageTextEntry> }>({
    doc: null,
    pages: new Map(),
  });

  if (cacheRef.current.doc !== doc) {
    cacheRef.current = { doc, pages: new Map() };
  }

  const scrollToHit = useCallback(
    (hit: PdfMatchHit | undefined) => {
      if (!hit) return;
      const stage = stageRef.current;
      const node = pageNodes.current?.get(hit.pageNumber);
      if (!stage || !node) return;
      const stageRect = stage.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const pageTopInStage = stage.scrollTop + (nodeRect.top - stageRect.top);
      const hitCenterY = pageTopInStage + nodeRect.height * (hit.top + hit.height / 2);
      stage.scrollTo({
        top: Math.max(0, hitCenterY - stage.clientHeight / 2),
        behavior: "auto",
      });
    },
    [stageRef, pageNodes],
  );

  useEffect(() => {
    if (!open || !doc || !query) {
      setHits([]);
      setCapped(false);
      setInvalid(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      const collected: PdfMatchHit[] = [];
      let hitCap = false;
      for (let pageNo = 1; pageNo <= doc.numPages; pageNo += 1) {
        if (cancelled) return;
        let entry = cacheRef.current.pages.get(pageNo);
        if (!entry) {
          try {
            entry = await extractPageEntry(doc, pageNo);
            cacheRef.current.pages.set(pageNo, entry);
          } catch {
            continue;
          }
        }
        if (cancelled) return;
        const res = findTextMatches(entry.text, query, options, PDF_MATCH_CAP - collected.length);
        if (res.invalid) {
          setInvalid(true);
          setHits([]);
          setCapped(false);
          return;
        }
        for (const span of res.matches) {
          const box = hitBoxForSpan(entry.spans, span.start, span.end);
          collected.push({ pageNumber: pageNo, ...box });
        }
        if (res.capped || collected.length >= PDF_MATCH_CAP) {
          hitCap = true;
          break;
        }
      }
      if (cancelled) return;
      setInvalid(false);
      setCapped(hitCap);
      setHits(collected);
      setIndex(0);
      if (collected[0]) scrollToHit(collected[0]);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, doc, query, options, scrollToHit]);

  const byPage = useMemo(() => {
    const map = new Map<number, PdfHitRect[]>();
    if (!open) return map;
    hits.forEach((hit, idx) => {
      const list = map.get(hit.pageNumber) ?? [];
      list.push({
        left: hit.left,
        top: hit.top,
        width: hit.width,
        height: hit.height,
        active: idx === index,
      });
      map.set(hit.pageNumber, list);
    });
    return map;
  }, [open, hits, index]);

  const step = useCallback(
    (delta: 1 | -1) => {
      if (hits.length === 0) return;
      const next = (index + delta + hits.length) % hits.length;
      setIndex(next);
      scrollToHit(hits[next]);
    },
    [hits, index, scrollToHit],
  );

  return {
    open,
    focusToken,
    query,
    options,
    current: hits.length > 0 ? index + 1 : 0,
    total: hits.length,
    capped,
    invalid,
    byPage,
    openFind: useCallback(() => {
      setOpen(true);
      setFocusToken((v) => v + 1);
    }, []),
    closeFind: useCallback(() => setOpen(false), []),
    setQuery,
    setOptions,
    nextMatch: () => step(1),
    prevMatch: () => step(-1),
  };
}
