import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { useAppStore } from "@/store/appStore";
import { REDUCED_MOTION_QUERY, waitForAnimations } from "@/lib/motion";

/**
 * Motion constants live in the framework-free kit (src/lib/motion/timing.ts)
 * and mirror the --motion-* tokens in tokens.css; re-exported here so existing
 * imports keep working. See docs/MOTION.md.
 */
export { MOTION, EASE } from "@/lib/motion";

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
 * animation runs on mount). Closing unmounts when the exit animations on
 * `ref` (and its subtree) finish, with a fallback of at least `exitMs`;
 * with no animation running it unmounts at once. Reduced motion unmounts
 * immediately. Without `ref` it falls back to a plain `exitMs` timer
 * (legacy; pass the surface ref).
 */
export function usePresence(
  open: boolean,
  exitMs: number,
  ref?: RefObject<Element | null>,
): { mounted: boolean; closing: boolean } {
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
  }, [open, mounted, reduced, exitMs]);

  // Layout effect: the exit class is committed, so getAnimations() sees it.
  useLayoutEffect(() => {
    if (!closing || open) return;
    const finish = () => {
      setMounted(false);
      setClosing(false);
    };
    const element = ref?.current;
    if (!element) {
      const timer = window.setTimeout(finish, exitMs);
      return () => window.clearTimeout(timer);
    }
    const controller = new AbortController();
    void waitForAnimations(element, { subtree: true, timeoutMs: exitMs, signal: controller.signal }).then(
      (result) => {
        if (result !== "aborted") finish();
      },
    );
    return () => controller.abort();
  }, [closing, open, exitMs, ref]);

  return { mounted, closing };
}
