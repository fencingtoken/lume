import { useEffect, useState } from "react";
import { useAppStore } from "@/store/appStore";

/**
 * Motion constants shared by the few places that need to delay an unmount or
 * mount a surface in a second frame. CSS owns the curves and durations (see
 * --motion-* in tokens.css); these values mirror them so JS choreography and
 * CSS never disagree. The one JS-driven animation, the file-tree FLIP slide,
 * takes its duration from `treeSlide` and its curve from the CSS token.
 * Keep in sync with docs/MOTION.md.
 */
export const MOTION = {
  /** press / hover feedback */
  fast: 120,
  /** small surface enter/exit */
  base: 180,
  /** drawers, palette, larger reveals */
  slow: 280,
  /** file tree: rows below a toggled folder slide (FLIP), --motion-tree-slide */
  treeSlide: 160,
  /** file tree: one entering row, --motion-tree-enter */
  treeEnter: 110,
  /** file tree: entrance stagger step (top-down), --motion-tree-enter-step */
  treeEnterStep: 6,
  /** file tree: one leaving row, --motion-tree-leave */
  treeLeave: 96,
  /** file tree: exit stagger step (bottom-up), --motion-tree-leave-step */
  treeLeaveStep: 8,
  /** file tree: is-revealing lifetime = max(slide, enter + step x cap) */
  treeReveal: 160,
  /** file tree: leaving copies lifetime = max(slide, leave + step x cap) */
  treeCollapse: 160,
  /** tab close: width + opacity before the store removes the tab */
  tabExit: 120,
  /** terminal drawer exit */
  terminalExit: 180,
  /** outline panel exit */
  outlineExit: 200,
  /** modal exit */
  modalExit: 140,
  /** stagger step and count cap; total stays <= ~96ms */
  staggerStep: 12,
  staggerCap: 8,
} as const;

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function systemPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/**
 * True when the OS asks for reduced motion or the in-app setting is on.
 * CSS handles the visual side (0.01ms override); this hook lets JS skip
 * delayed mounts/unmounts and stagger bookkeeping entirely.
 */
export function useReducedMotion(): boolean {
  const setting = useAppStore((state) => state.settings.reduceMotion);
  const [system, setSystem] = useState(systemPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    const onChange = () => setSystem(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  return setting || system;
}

/**
 * Keeps a surface mounted while it animates out, then removes it.
 * Returns `closing` for the exit class. Opening is immediate (CSS enter
 * animation runs on mount), closing waits for `exitMs` unless motion is reduced.
 */
export function usePresence(open: boolean, exitMs: number): { mounted: boolean; closing: boolean } {
  const reduced = useReducedMotion();
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    if (reduced || exitMs <= 0) {
      setMounted(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, reduced, exitMs]);

  return { mounted, closing };
}
