import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * One highlight element that slides between the rows of a list on keyboard or
 * pointer navigation (docs/MOTION.md, "Command palette").
 *
 * The list stays instant: rows never animate, and the active row's colour flips
 * in the same commit as the index. Only the highlight moves, with a CSS
 * `transform` transition (--motion-fast), so a held arrow key retargets from
 * where the highlight is on screen. It snaps (no transition) when it is first
 * placed, when `resetKey` changes (new query, reopen) and when the jump is
 * longer than the visible list, e.g. wrapping from the last row to the first.
 * Reduced motion collapses the transition through the global CSS override.
 *
 * The list must be the highlight's containing block (`position: relative`).
 */
export function useSlidingHighlight(
  listRef: RefObject<HTMLElement | null>,
  selector: string | null,
  resetKey: unknown,
): RefObject<HTMLDivElement | null> {
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const placed = useRef<{ key: unknown; top: number } | null>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const highlight = highlightRef.current;
    if (!list || !highlight) {
      placed.current = null;
      return;
    }
    const target = selector ? list.querySelector<HTMLElement>(selector) : null;
    if (!target) {
      highlight.style.opacity = "0";
      placed.current = null;
      return;
    }
    const listRect = list.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const top = rect.top - listRect.top - list.clientTop + list.scrollTop;
    const left = rect.left - listRect.left - list.clientLeft + list.scrollLeft;
    const previous = placed.current;
    const snap =
      previous === null ||
      !Object.is(previous.key, resetKey) ||
      Math.abs(previous.top - top) > list.clientHeight;
    if (snap) highlight.style.transition = "none";
    highlight.style.width = rect.width + "px";
    highlight.style.height = rect.height + "px";
    highlight.style.transform = "translate3d(" + left + "px, " + top + "px, 0)";
    highlight.style.opacity = "";
    if (snap) {
      // Flush the snapped position before the transition comes back.
      void highlight.offsetWidth;
      highlight.style.transition = "";
    }
    placed.current = { key: resetKey, top };
  });

  return highlightRef;
}
