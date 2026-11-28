import { MOTION } from "@/lib/motion";

/**
 * Tooltip warm start, shared by every tooltip in the window.
 *
 * A cold hover waits the intent delay (--motion-hover-delay) so a pointer
 * crossing the toolbar does not flash tips. Once the reader is reading tips,
 * the next one shows at once: while a tip is on screen, or within
 * --motion-hover-warm after one hid, moving to a neighbouring icon skips the
 * delay. Past that window the next hover is cold again.
 *
 * Two kinds of tips use it: IconButton's portal tips (JS timers, below) and
 * the CSS [data-tip] pseudo-element tips, which read the root attribute
 * data-tip-warm (base.css) kept in sync by installCssTipWarmth().
 */

export const TIP_WARM_ATTR = "data-tip-warm";

export interface TipWarmth {
  /** True when the next tip should skip the intent delay. */
  isWarm: (now?: number) => boolean;
  /** A tip became visible. */
  shown: () => void;
  /** A visible tip went away; opens the warm window. */
  hidden: (now?: number) => void;
}

export interface TipWarmthOptions {
  warmMs?: number;
  clock?: () => number;
  /** Called whenever the warm state may have changed (root attribute sync). */
  onChange?: (warm: boolean) => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createTipWarmth({
  warmMs = MOTION.hoverWarm,
  clock = () => performance.now(),
  onChange,
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}: TipWarmthOptions = {}): TipWarmth {
  let visible = 0;
  let hiddenAt = Number.NEGATIVE_INFINITY;
  let coolTimer: unknown = null;

  const isWarm = (now = clock()) => visible > 0 || now - hiddenAt < warmMs;
  const notify = () => onChange?.(isWarm());

  return {
    isWarm,
    shown() {
      visible += 1;
      if (coolTimer !== null) {
        clearTimer(coolTimer);
        coolTimer = null;
      }
      notify();
    },
    hidden(now = clock()) {
      visible = Math.max(0, visible - 1);
      hiddenAt = now;
      notify();
      if (coolTimer !== null) clearTimer(coolTimer);
      // Cool down once the window passes, so a later hover waits again.
      coolTimer = setTimer(() => {
        coolTimer = null;
        notify();
      }, warmMs);
    },
  };
}

function syncRootAttr(warm: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (warm) root.setAttribute(TIP_WARM_ATTR, "");
  else root.removeAttribute(TIP_WARM_ATTR);
}

/** The window's shared warmth; IconButton and the CSS tips both feed it. */
export const tipWarmth: TipWarmth = createTipWarmth({ onChange: syncRootAttr });

/**
 * Feeds CSS [data-tip] hovers into tipWarmth: leaving a [data-tip] element
 * whose tip was on screen (hovered past the delay, or entered warm) opens the
 * warm window, and the root attribute lets the next CSS tip skip its delay.
 * Pointer events only; keyboard focus does not show CSS tips. Returns the
 * uninstall callback.
 */
export function installCssTipWarmth(
  target: Document = document,
  warmth: TipWarmth = tipWarmth,
  delayMs: number = MOTION.hoverDelay,
  clock: () => number = () => performance.now(),
): () => void {
  let current: { element: Element; since: number; warm: boolean } | null = null;
  const onPointerOver = (event: Event) => {
    const node = event.target;
    const element = node instanceof Element ? node.closest("[data-tip]") : null;
    if (element === (current?.element ?? null)) return;
    const now = clock();
    if (current && (current.warm || now - current.since >= delayMs)) {
      // Count the CSS tip as shown and hidden in one go: it was on screen
      // until now, and only its end matters for the warm window.
      warmth.shown();
      warmth.hidden(now);
    }
    current = element ? { element, since: now, warm: warmth.isWarm(now) } : null;
  };
  target.addEventListener("pointerover", onPointerOver, true);
  return () => target.removeEventListener("pointerover", onPointerOver, true);
}
