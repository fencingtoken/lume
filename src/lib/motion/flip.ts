import { EASE, MOTION } from "./timing";
import { prefersReducedMotion } from "./reducedMotion";

/** Boxes recorded before a DOM change. */
export type FlipSnapshot = Map<Element, DOMRectReadOnly>;

export interface FlipOptions {
  /** ms, default MOTION.base */
  duration?: number;
  /** default EASE.emphasized */
  easing?: string;
  /** Animation id; a new flip cancels running flips with the same id. */
  id?: string;
  /** Also animate size changes with `scale` (default false: position only). */
  scale?: boolean;
  /** Skip moves smaller than this many px (default 0.5). */
  minDelta?: number;
  /** Override the reduced-motion check (tests, callers that already know). */
  reduced?: boolean;
}

export const FLIP_ID = "lm-flip";

/**
 * First: record where elements are on screen. Boxes include any running flip,
 * so a flip started mid-flight continues from what the reader sees.
 */
export function measureFlip(elements: Iterable<Element>): FlipSnapshot {
  const snapshot: FlipSnapshot = new Map();
  for (const element of elements) snapshot.set(element, element.getBoundingClientRect());
  return snapshot;
}

function cancelFlips(element: Element, id: string): void {
  for (const animation of element.getAnimations()) if (animation.id === id) animation.cancel();
}

/**
 * Last, Invert, Play: after the DOM change, slide every element from its
 * recorded box to its new one. Uses the individual `translate`/`scale`
 * properties through WAAPI, so it composes with the element's own CSS
 * transform and stays compositor-only. Elements without a snapshot (new
 * rows) or that did not move are left alone. Returns the started animations.
 */
export function flip(elements: Iterable<Element>, before: FlipSnapshot, options: FlipOptions = {}): Animation[] {
  const id = options.id ?? FLIP_ID;
  const reduced = options.reduced ?? prefersReducedMotion();
  const minDelta = options.minDelta ?? 0.5;
  const started: Animation[] = [];
  const targets = [...elements];
  // Cancel first, measure second: "last" must be the layout box, not a box
  // still offset by the previous flip.
  for (const element of targets) cancelFlips(element, id);
  if (reduced) return started;
  const timing: KeyframeAnimationOptions = {
    duration: options.duration ?? MOTION.base,
    easing: options.easing ?? EASE.emphasized,
    id,
  };
  for (const element of targets) {
    const first = before.get(element);
    if (!first || typeof element.animate !== "function") continue;
    const last = element.getBoundingClientRect();
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    const sx = options.scale && last.width > 0 ? first.width / last.width : 1;
    const sy = options.scale && last.height > 0 ? first.height / last.height : 1;
    const moved = Math.abs(dx) >= minDelta || Math.abs(dy) >= minDelta;
    const resized = Math.abs(sx - 1) > 0.001 || Math.abs(sy - 1) > 0.001;
    if (!moved && !resized) continue;
    const from: Keyframe = { translate: `${dx}px ${dy}px` };
    const to: Keyframe = { translate: "0px 0px" };
    if (resized) {
      from.scale = `${sx} ${sy}`;
      to.scale = "1 1";
      from.transformOrigin = to.transformOrigin = "top left";
    }
    started.push(element.animate([from, to], timing));
  }
  return started;
}
