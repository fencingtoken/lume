/**
 * Reduced motion = the OS preference OR the in-app setting. App mirrors
 * settings.reduceMotion to <html data-reduce-motion="true">, so framework-free
 * code can read both without the store.
 */
export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
export const REDUCE_MOTION_ATTR = "data-reduce-motion";

function root(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.documentElement;
}

export function systemPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

export function settingReducesMotion(): boolean {
  return root()?.getAttribute(REDUCE_MOTION_ATTR) === "true";
}

/** True when either signal asks for instant state changes. */
export function prefersReducedMotion(): boolean {
  return settingReducesMotion() || systemPrefersReducedMotion();
}

/** Calls back with the combined value whenever either signal changes. */
export function onReducedMotionChange(callback: (reduced: boolean) => void): () => void {
  let last = prefersReducedMotion();
  const update = () => {
    const next = prefersReducedMotion();
    if (next === last) return;
    last = next;
    callback(next);
  };
  const cleanups: Array<() => void> = [];
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const media = window.matchMedia(REDUCED_MOTION_QUERY);
    media.addEventListener("change", update);
    cleanups.push(() => media.removeEventListener("change", update));
  }
  const element = root();
  if (element && typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(update);
    observer.observe(element, { attributes: true, attributeFilter: [REDUCE_MOTION_ATTR] });
    cleanups.push(() => observer.disconnect());
  }
  return () => cleanups.forEach((cleanup) => cleanup());
}
