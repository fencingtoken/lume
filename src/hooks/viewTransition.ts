import { flushSync } from "react-dom";
import { prefersReducedMotion } from "@/lib/motion";

type TransitionDocument = Document & {
  startViewTransition?: (callback: () => void) => { finished?: Promise<unknown> } | undefined;
};

/** While set on <html>, the page is not captured as a root snapshot (base.css). */
const LIVE_ATTR = "data-vt-live";

/**
 * Runs a React state update inside the browser View Transitions API when it is
 * available, giving a real cross-dissolve between the outgoing and incoming
 * viewer snapshots. Falls back to the normal (already animated) update.
 * Reduced motion (OS or in-app setting) applies the update directly: the
 * ::view-transition-* pseudo-elements are not covered by the CSS * override.
 */
export function runViewTransition(update: () => void): void {
  if (typeof document === "undefined") {
    update();
    return;
  }
  const doc = document as TransitionDocument;
  if (typeof doc.startViewTransition !== "function" || prefersReducedMotion()) {
    update();
    return;
  }
  // Only the named viewer is snapshotted; the rest of the page stays live, so a
  // second tab click or a drag during the cross-dissolve reaches the DOM.
  const root = doc.documentElement;
  root.setAttribute(LIVE_ATTR, "true");
  const transition = doc.startViewTransition(() => {
    flushSync(update);
  });
  const done = () => root.removeAttribute(LIVE_ATTR);
  if (transition?.finished) void transition.finished.then(done, done);
  else done();
}
