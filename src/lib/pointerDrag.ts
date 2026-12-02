/**
 * Window-level pointer tracking for the resize handles (sidebar, terminal
 * drawer, split divider, commit view file list).
 *
 * Moves are coalesced to one callback per animation frame, and callers write
 * the live size straight to the DOM, so a drag never re-renders the React tree
 * on pointermove; the final value is committed once in `onEnd`. A drag also
 * ends on pointercancel and when the window loses focus, so a gesture the
 * system interrupts can never leave a handle glued to the pointer.
 */
export interface PointerDragHandlers {
  /** Cursor shown on the body while the drag lasts. */
  cursor: string;
  /** Receives the latest pointer event of each frame. */
  onMove: (event: PointerEvent) => void;
  /** Called once, after the final move has been applied. */
  onEnd: () => void;
}

/** Starts tracking immediately; the returned disposer cancels without `onEnd`. */
export function trackPointerDrag({ cursor, onMove, onEnd }: PointerDragHandlers): () => void {
  let frame = 0;
  let pending: PointerEvent | null = null;
  let done = false;

  const flush = () => {
    frame = 0;
    const event = pending;
    pending = null;
    if (event) onMove(event);
  };

  const move = (event: PointerEvent) => {
    pending = event;
    if (frame === 0) frame = window.requestAnimationFrame(flush);
  };

  const dispose = () => {
    done = true;
    if (frame !== 0) window.cancelAnimationFrame(frame);
    frame = 0;
    pending = null;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("blur", end);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  };

  function end() {
    if (done) return;
    // Apply a move that is still waiting for its frame, then commit.
    if (frame !== 0) {
      window.cancelAnimationFrame(frame);
      flush();
    }
    dispose();
    onEnd();
  }

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", end);
  document.body.style.cursor = cursor;
  document.body.style.userSelect = "none";
  return dispose;
}
