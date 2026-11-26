/**
 * Loops (spinners, skeleton shimmer, the playing record) pause while nobody
 * can see them. tokens.css sets animation-play-state: paused on everything
 * under [data-motion-paused="true"]; this module only toggles the attribute.
 * CSS animation-play-state is used instead of Animation.pause() because a
 * WAAPI pause would make the element ignore its own play-state rules
 * (the record's data-playing toggle) until play() is called.
 */
export const MOTION_PAUSED_ATTR = "data-motion-paused";

export function setMotionPaused(element: Element, paused: boolean): void {
  if (paused) element.setAttribute(MOTION_PAUSED_ATTR, "true");
  else element.removeAttribute(MOTION_PAUSED_ATTR);
}

export function isMotionPaused(element: Element): boolean {
  return element.closest(`[${MOTION_PAUSED_ATTR}="true"]`) !== null;
}

function hiddenOrInert(element: Element): boolean {
  return element.hasAttribute("hidden") || element.hasAttribute("inert");
}

/**
 * Pauses CSS animations inside `element` while it is `hidden` or `inert`
 * (cached viewers, parked panes). Returns a cleanup that disconnects and
 * clears the attribute.
 */
export function pauseWhenHidden(element: Element): () => void {
  const sync = () => setMotionPaused(element, hiddenOrInert(element));
  sync();
  if (typeof MutationObserver === "undefined") return () => setMotionPaused(element, false);
  const observer = new MutationObserver(sync);
  observer.observe(element, { attributes: true, attributeFilter: ["hidden", "inert"] });
  return () => {
    observer.disconnect();
    setMotionPaused(element, false);
  };
}

const installed = new WeakMap<Document, () => void>();

/**
 * Pauses every CSS animation while the page is hidden (minimised or occluded
 * window, background tab). Idempotent; call once at startup.
 */
export function installMotionPause(doc: Document = document): () => void {
  const existing = installed.get(doc);
  if (existing) return existing;
  const sync = () => setMotionPaused(doc.documentElement, doc.visibilityState === "hidden");
  sync();
  doc.addEventListener("visibilitychange", sync);
  const cleanup = () => {
    doc.removeEventListener("visibilitychange", sync);
    setMotionPaused(doc.documentElement, false);
    installed.delete(doc);
  };
  installed.set(doc, cleanup);
  return cleanup;
}
