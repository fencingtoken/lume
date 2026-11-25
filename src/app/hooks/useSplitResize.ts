import { useEffect, useRef, useState } from "react";
import { clampSplitRatio } from "@/store/appStore";
import { trackPointerDrag } from "@/app/pointerDrag";

/** Formats shared by the rendered split attributes and the live drag writes. */
export const splitPercent = (ratio: number) => (ratio * 100).toFixed(2) + "%";
export const splitRatioAttr = (ratio: number) => ratio.toFixed(3);

/** Live divider position during a drag, mirroring what render would write. */
function applySplitRatio(viewer: HTMLElement, splitter: HTMLElement | null, ratio: number): void {
  viewer.style.setProperty("--split-percent", splitPercent(ratio));
  viewer.dataset.splitRatio = splitRatioAttr(ratio);
  if (!splitter) return;
  splitter.dataset.splitRatio = splitRatioAttr(ratio);
  splitter.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
}

/** Divider drag between the primary and secondary viewers. */
export function useSplitResize(splitRatio: number, setSplitRatio: (ratio: number) => void) {
  const splitRef = useRef<HTMLElement | null>(null);
  const splitterRef = useRef<HTMLDivElement | null>(null);
  const [draggingSplit, setDraggingSplit] = useState(false);

  // Divider drag: pointer position relative to the viewers container, with the
  // secondary pane's share clamped to 25–75%. The live ratio is written to the
  // DOM; the store (and localStorage) receive it once, on release.
  const splitRatioRef = useRef(splitRatio);
  splitRatioRef.current = splitRatio;

  useEffect(() => {
    if (!draggingSplit) return;
    let live = splitRatioRef.current;
    return trackPointerDrag({
      cursor: "col-resize",
      onMove: (event) => {
        const element = splitRef.current;
        if (!element) return;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0) return;
        live = clampSplitRatio((rect.right - event.clientX) / rect.width);
        applySplitRatio(element, splitterRef.current, live);
      },
      onEnd: () => {
        setDraggingSplit(false);
        setSplitRatio(live);
      },
    });
  }, [draggingSplit, setSplitRatio]);

  return { splitRef, splitterRef, draggingSplit, setDraggingSplit };
}
