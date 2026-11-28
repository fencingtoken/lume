import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { FindQueryOptions } from "@/ui/FloatingFindCard";
import {
  clearDomHighlights,
  collectDomRanges,
  paintDomHighlights,
  scrollRangeIntoScroller,
} from "./domFind";

export interface UseDomFindOptions {
  /** Root element whose text nodes are searched. */
  contentRef: RefObject<HTMLElement | null>;
  /** Scroll container used to centre the active match. */
  scrollerRef: RefObject<HTMLElement | null>;
  /** Changes whenever the rendered DOM changes (re-indexes matches). */
  revision: unknown;
  /** False when the surface is hidden or another mode owns Cmd+F (e.g. Markdown edit). */
  enabled?: boolean;
}

export function useDomFind({ contentRef, scrollerRef, revision, enabled = true }: UseDomFindOptions) {
  const [open, setOpen] = useState(false);
  const [focusToken, setFocusToken] = useState(0);
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<FindQueryOptions>({
    caseSensitive: false,
    wholeWord: false,
    regexp: false,
  });
  const [index, setIndex] = useState(0);
  const owner = useMemo(() => Symbol("dom-find"), []);
  const rangesRef = useRef<Range[]>([]);
  const [meta, setMeta] = useState<{ total: number; capped: boolean; invalid: boolean }>({
    total: 0,
    capped: false,
    invalid: false,
  });

  const openWithSeed = useCallback(() => {
    const selection = window.getSelection()?.toString().trim() ?? "";
    if (selection && !selection.includes("\n") && selection.length <= 160) {
      const root = contentRef.current;
      const anchor = window.getSelection()?.anchorNode;
      if (root && anchor && root.contains(anchor)) {
        setQuery(selection);
      }
    }
    setOpen(true);
    setFocusToken((value) => value + 1);
  }, [contentRef]);

  const close = useCallback(() => {
    setOpen(false);
    clearDomHighlights(owner);
  }, [owner]);

  useEffect(() => {
    if (!enabled && open) {
      setOpen(false);
      clearDomHighlights(owner);
    }
  }, [enabled, open, owner]);

  // Recompute matches when open, query, options, or rendered content changes.
  useEffect(() => {
    if (!open || !enabled || !contentRef.current) {
      rangesRef.current = [];
      setMeta({ total: 0, capped: false, invalid: false });
      clearDomHighlights(owner);
      return;
    }
    const result = collectDomRanges(contentRef.current, query, options);
    rangesRef.current = result.ranges;
    setMeta({ total: result.ranges.length, capped: result.capped, invalid: result.invalid });
    const clamped = result.ranges.length > 0 ? Math.min(index, result.ranges.length - 1) : 0;
    if (clamped !== index) setIndex(clamped);
    paintDomHighlights(owner, result.ranges, clamped);
    if (result.ranges[clamped]) {
      scrollRangeIntoScroller(result.ranges[clamped]!, scrollerRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, enabled, query, options, revision, owner]);

  useEffect(() => () => clearDomHighlights(owner), [owner]);

  const step = useCallback(
    (delta: 1 | -1) => {
      const ranges = rangesRef.current;
      if (ranges.length === 0) return;
      const next = (index + delta + ranges.length) % ranges.length;
      setIndex(next);
      paintDomHighlights(owner, ranges, next);
      const target = ranges[next];
      if (target) scrollRangeIntoScroller(target, scrollerRef.current);
    },
    [index, owner, scrollerRef],
  );

  return {
    open,
    focusToken,
    query,
    options,
    current: meta.total > 0 ? index + 1 : 0,
    total: meta.total,
    capped: meta.capped,
    invalid: meta.invalid,
    openFind: openWithSeed,
    closeFind: close,
    setQuery: (next: string) => {
      setIndex(0);
      setQuery(next);
    },
    setOptions: (next: FindQueryOptions) => {
      setIndex(0);
      setOptions(next);
    },
    nextMatch: () => step(1),
    prevMatch: () => step(-1),
  };
}
