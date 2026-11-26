import { MOTION, prefersReducedMotion } from "@/lib/motion";
import type { LineHunk } from "@/features/viewer/code/changeDiff";
import "@/features/viewer/code/changeMarks.css";

/** Runs start() once the element is on screen; returns a cleanup for both. */
export function whenVisible(element: Element, start: () => () => void): () => void {
  let stop: (() => void) | null = null;
  if (typeof IntersectionObserver === "undefined") {
    stop = start();
    return () => stop?.();
  }
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting) || stop) return;
    observer.disconnect();
    stop = start();
  });
  observer.observe(element);
  return () => {
    observer.disconnect();
    stop?.();
  };
}

/**
 * Line washes over the read-only source <pre> (no wrapping, fixed line
 * height), same fade and reduced-motion rule as the preview blocks.
 */
export function markSourceLines(pre: HTMLElement, scroller: HTMLElement | null, hunks: LineHunk[]): () => void {
  const style = getComputedStyle(pre);
  const code = pre.firstElementChild as HTMLElement | null;
  const lineHeight = parseFloat(getComputedStyle(code ?? pre).lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return () => {};
  const top = parseFloat(style.paddingTop) || 0;
  const reduced = prefersReducedMotion();
  const washes: HTMLElement[] = [];
  for (const hunk of hunks) {
    if (hunk.newTo <= hunk.newFrom) continue;
    const wash = document.createElement("div");
    wash.className = reduced ? "md-source-wash" : "md-source-wash is-fading";
    wash.style.top = top + hunk.newFrom * lineHeight + "px";
    wash.style.height = (hunk.newTo - hunk.newFrom) * lineHeight + "px";
    wash.style.zIndex = "-1";
    washes.push(wash);
  }
  if (washes.length === 0) return () => {};
  pre.style.position = "relative";
  pre.style.isolation = "isolate";
  pre.prepend(...washes);
  let done = false;
  const clear = () => {
    if (done) return;
    done = true;
    for (const wash of washes) wash.remove();
    pre.style.position = "";
    pre.style.isolation = "";
    scroller?.removeEventListener("scroll", onScroll);
    window.clearTimeout(timer);
  };
  const startTop = scroller?.scrollTop ?? 0;
  const onScroll = () => {
    if (scroller && Math.abs(scroller.scrollTop - startTop) > scroller.clientHeight) clear();
  };
  let timer = 0;
  if (reduced) scroller?.addEventListener("scroll", onScroll, { passive: true });
  else {
    washes[washes.length - 1].addEventListener("animationend", clear, { once: true });
    timer = window.setTimeout(clear, MOTION.changeWash + 400);
  }
  return clear;
}

/**
 * Briefly marks the rendered blocks whose source lines changed in an external
 * reload. A block covers the lines from its data-source-line up to the next
 * tagged block in document order, so a list marks the item that changed, not
 * the whole list. The wash is a pseudo-element whose opacity fades
 * (md-change-wash); the class goes on animationend, with a fallback. Under
 * reduced motion the tint is static and clears once the reader scrolls a
 * viewport away. Returns a cleanup that removes every mark.
 */
export function markChangedBlocks(content: HTMLElement, scroller: HTMLElement | null, hunks: LineHunk[]): () => void {
  const blocks = [...content.querySelectorAll<HTMLElement>("[data-source-line]")];
  const starts = blocks.map((block) => Number(block.dataset.sourceLine));
  const changed: HTMLElement[] = [];
  let h = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const start = starts[i];
    if (!Number.isFinite(start)) continue;
    let end = Infinity;
    for (let j = i + 1; j < blocks.length; j += 1) {
      if (Number.isFinite(starts[j]) && starts[j] > start) {
        end = starts[j];
        break;
      }
    }
    // Hunks are 0-based half-open new-line ranges; source lines are 1-based.
    while (h < hunks.length && Math.max(hunks[h].newTo, hunks[h].newFrom + 1) < start) h += 1;
    for (let k = h; k < hunks.length; k += 1) {
      const from = hunks[k].newFrom + 1;
      const to = Math.max(hunks[k].newTo, hunks[k].newFrom + 1);
      if (from >= end) break;
      if (to >= start) {
        changed.push(blocks[i]);
        break;
      }
    }
  }
  if (changed.length === 0) return () => {};
  const reduced = prefersReducedMotion();
  const className = reduced ? "md-changed-static" : "md-changed";
  for (const block of changed) block.classList.add(className);
  let done = false;
  const clear = () => {
    if (done) return;
    done = true;
    for (const block of changed) block.classList.remove("md-changed", "md-changed-static");
    content.removeEventListener("animationend", onEnd);
    scroller?.removeEventListener("scroll", onScroll);
    window.clearTimeout(timer);
  };
  let remaining = changed.length;
  const onEnd = (event: AnimationEvent) => {
    if (event.animationName !== "md-change-wash") return;
    (event.target as HTMLElement).classList.remove("md-changed");
    remaining -= 1;
    if (remaining <= 0) clear();
  };
  const startTop = scroller?.scrollTop ?? 0;
  const onScroll = () => {
    if (scroller && Math.abs(scroller.scrollTop - startTop) > scroller.clientHeight) clear();
  };
  let timer = 0;
  if (reduced) {
    scroller?.addEventListener("scroll", onScroll, { passive: true });
  } else {
    content.addEventListener("animationend", onEnd);
    // Fallback only; the fade normally ends on animationend.
    timer = window.setTimeout(clear, MOTION.changeWash + 400);
  }
  return clear;
}
