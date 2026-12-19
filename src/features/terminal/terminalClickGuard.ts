/**
 * A press on the terminal grid starts xterm's selection on mousedown, and
 * every mousemove while the button is held extends it. While a command is
 * streaming output the buffer scrolls under the pointer between those two
 * events, so the buffer row of the press and the row of a 1–2 px click
 * jitter drift apart and a plain click would select every row that scrolled
 * past. Swallow moves within a few pixels of a left-button press on the
 * terminal screen; the first move past that starts a normal drag selection.
 */
export const TERMINAL_CLICK_SLOP = 6;

interface Closable {
  closest(selector: string): Element | null;
}

function closestTarget(event: Event): Closable | null {
  const target = (event as MouseEvent).target as unknown;
  if (typeof target !== "object" || target === null) return null;
  const closest = (target as { closest?: unknown }).closest;
  return typeof closest === "function" ? (target as Closable) : null;
}

/**
 * Installs the guard for one terminal host. Listeners are attached in the
 * capture phase on `scope` (the window), which runs before xterm's own
 * document-level mousemove listener. Returns a disposer.
 */
export function installTerminalClickGuard(
  scope: EventTarget,
  host: Pick<HTMLElement, "contains">,
  slop: number = TERMINAL_CLICK_SLOP,
): () => void {
  let press: { x: number; y: number } | null = null;

  const onDown = (event: Event) => {
    const mouse = event as MouseEvent;
    const element = closestTarget(event);
    const onGrid =
      element !== null &&
      element.closest(".xterm-screen") !== null &&
      host.contains(element as unknown as Node);
    press = mouse.button === 0 && onGrid ? { x: mouse.clientX, y: mouse.clientY } : null;
  };

  const onMove = (event: Event) => {
    if (!press) return;
    const mouse = event as MouseEvent;
    if ((mouse.buttons & 1) === 0) {
      press = null;
      return;
    }
    if (Math.hypot(mouse.clientX - press.x, mouse.clientY - press.y) <= slop) {
      // Still a click, not a drag: xterm must not see the scroll-induced row change.
      mouse.stopPropagation();
      return;
    }
    press = null;
  };

  const onUp = () => {
    press = null;
  };

  scope.addEventListener("mousedown", onDown, true);
  scope.addEventListener("mousemove", onMove, true);
  scope.addEventListener("mouseup", onUp, true);
  return () => {
    scope.removeEventListener("mousedown", onDown, true);
    scope.removeEventListener("mousemove", onMove, true);
    scope.removeEventListener("mouseup", onUp, true);
  };
}
