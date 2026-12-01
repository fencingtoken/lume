import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useReducedMotion } from "@/hooks/useMotion";
import { EASE, EXIT_FALLBACK_SLACK, MOTION } from "@/lib/motion";

/**
 * Drawer motion for the terminal (bottom) and the outline (right edge), see
 * docs/MOTION.md. Transform only; no per-frame layout or paint of the frame.
 *
 * Layout changes once per toggle and never per frame. Where that one layout
 * happens depends on the drawer's surface (`placement`):
 * - "overlay" (an opaque drawer, the terminal): on open the drawer takes its
 *   final size at once but a negative margin lets it overlay the viewer while
 *   it slides in; when it lands the margin goes and the viewer shrinks under
 *   it, hidden. On close the viewer takes the space back at once, under the
 *   drawer, which slides out over it.
 * - "inset" (a translucent drawer, the outline): it must never cover the
 *   viewer, whose text would show through. On open the viewer shrinks at once
 *   and the drawer slides into the space it left; on close the drawer slides
 *   out of its space and the viewer takes it back when it is gone.
 * The drawer is a fixed-size frame (overflow: hidden, never moves) holding a
 * layer that translates; the frame clips it at the edge, so the drawer reads
 * as coming out from behind the status bar / window edge, and each frame is a
 * compositor-only transform (an animated clip-path dropped frames in Chromium).
 * Interrupting reverses from the current position. The exit ends on the
 * animation's `finish` with a timeout fallback; reduced motion is instant.
 */
export type DrawerAxis = "y" | "x";
/** How the drawer meets the viewer while it moves; see the header comment. */
export type DrawerPlacement = "overlay" | "inset";

export interface DrawerMotionOptions {
  placement: DrawerPlacement;
  /** Slide in when the hook mounts already open (the terminal mounts on first open). */
  animateOnMount?: boolean;
}

// Enter at --motion-base on the emphasized curve; exit faster at --motion-fast.
const ENTER_MS = MOTION.base;
const EXIT_MS = MOTION.fast;

function frame(axis: DrawerAxis, p: number): Keyframe {
  const pct = (p * 100).toFixed(3) + "%";
  return { transform: axis === "y" ? "translateY(" + pct + ")" : "translateX(" + pct + ")" };
}

/** 0 = in place, 1 = fully hidden past its edge, read from what is on screen. */
function progressOf(el: HTMLElement, axis: DrawerAxis): number {
  const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform);
  const size = axis === "y" ? el.offsetHeight : el.offsetWidth;
  if (size <= 0) return 0;
  return Math.min(1, Math.max(0, (axis === "y" ? matrix.m42 : matrix.m41) / size));
}

/**
 * Returns `shown`: true while open or sliding out. Keep the element rendered
 * (and laid out) while it is true.
 */
export function useDrawerMotion(
  ref: RefObject<HTMLElement | null>,
  layerRef: RefObject<HTMLElement | null>,
  open: boolean,
  axis: DrawerAxis,
  { placement, animateOnMount = false }: DrawerMotionOptions,
): boolean {
  const reducedNow = useReducedMotion();
  const reducedRef = useRef(reducedNow);
  reducedRef.current = reducedNow;
  const [shown, setShown] = useState(open);
  // Opening never costs a commit: show in the same render.
  if (open && !shown) setShown(true);
  const animation = useRef<Animation | null>(null);
  const fallbackRef = useRef(0);
  const previous = useRef<boolean | null>(animateOnMount ? false : open);
  const margin = axis === "y" ? "marginTop" : "marginLeft";

  useEffect(() => () => window.clearTimeout(fallbackRef.current), []);

  // Settled closed: drop the held exit frame in the same commit that hides it.
  useLayoutEffect(() => {
    if (open || shown) return;
    animation.current?.cancel();
    animation.current = null;
    const el = ref.current;
    if (el) {
      el.style[margin] = "";
      el.style.pointerEvents = "";
    }
  }, [open, shown, ref, margin]);

  useLayoutEffect(() => {
    const el = ref.current;
    const layer = layerRef.current;
    const changed = previous.current !== open;
    previous.current = open;
    if (!changed) return;
    if (!el || !layer || reducedRef.current) {
      animation.current?.cancel();
      animation.current = null;
      if (el) {
        el.style[margin] = "";
        el.style.pointerEvents = "";
      }
      if (!open) setShown(false);
      return;
    }
    const from = animation.current ? progressOf(layer, axis) : open ? 1 : 0;
    animation.current?.cancel();
    if (placement === "overlay") {
      // Take no space while moving; see the header comment. While it overlays
      // the viewer it must not catch input meant for what is underneath (the
      // rail toggle that started it, the viewer).
      const size = axis === "y" ? el.offsetHeight : el.offsetWidth;
      el.style[margin] = -size + "px";
      el.style.pointerEvents = "none";
    }
    // "inset" keeps its space throughout: nothing to change on the frame.
    const to = open ? 0 : 1;
    const distance = Math.abs(to - from);
    const duration = Math.max(40, Math.round((open ? ENTER_MS : EXIT_MS) * distance));
    const running = layer.animate([frame(axis, from), frame(axis, to)], {
      duration,
      easing: open ? EASE.emphasized : EASE.exit,
      fill: "both",
    });
    animation.current = running;
    // Not tied to this effect's cleanup: a StrictMode re-run (or any re-run
    // that does not flip `open`) must not orphan a running slide.
    window.clearTimeout(fallbackRef.current);
    const finish = () => {
      if (animation.current !== running) return;
      window.clearTimeout(fallbackRef.current);
      if (!open) {
        // Keep the last (hidden) frame until the commit that hides the drawer.
        setShown(false);
        return;
      }
      running.cancel();
      animation.current = null;
      el.style[margin] = "";
      el.style.pointerEvents = "";
    };
    // finish can stall (hidden window, display:none); never leave it half-way.
    fallbackRef.current = window.setTimeout(finish, duration + EXIT_FALLBACK_SLACK);
    running.addEventListener("finish", finish);
    // Only a change of `open` starts or reverses a slide.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return open || shown;
}
