import { flushSync } from "react-dom";

type TransitionDocument = Document & {
  startViewTransition?: (callback: () => void) => unknown;
};

/**
 * Runs a React state update inside the browser View Transitions API when it is
 * available, giving a real cross-dissolve between the outgoing and incoming
 * viewer snapshots. Falls back to the normal (already animated) update.
 */
export function runViewTransition(update: () => void): void {
  if (typeof document === "undefined") {
    update();
    return;
  }
  const doc = document as TransitionDocument;
  if (typeof doc.startViewTransition !== "function") {
    update();
    return;
  }
  doc.startViewTransition(() => {
    flushSync(update);
  });
}
