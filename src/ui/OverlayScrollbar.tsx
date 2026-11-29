import { useEffect, useRef, useState, type RefObject } from "react";
import "./overlay-scrollbar.css";

/** Width of the strip that grabs the thumb, from the host's right edge. */
const GRAB = 10;

/**
 * A scrollbar drawn over the content instead of taking a column: the list keeps
 * its full width (row highlights reach the card edge) and the thumb fades in
 * while the pointer is over the list or right after it scrolls, like the
 * overlay scrollbars in VS Code. The scroller must hide its native bar
 * (`scrollbar-width: none`), otherwise it would reserve the column back.
 *
 * The thumb itself is pointer-transparent, so clicks and right-clicks in that
 * strip still reach the rows; dragging is picked up on the host when a press
 * starts in the last {@link GRAB} pixels.
 */
export function OverlayScrollbar({ target, host }: { target: RefObject<HTMLElement | null>; host?: RefObject<HTMLElement | null> }) {
  const thumbRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const hideTimer = useRef<number | null>(null);
  const dragging = useRef(false);

  useEffect(() => {
    const scroller = target.current;
    const thumb = thumbRef.current;
    if (!scroller || !thumb) return;

    const layout = () => {
      const view = scroller.clientHeight;
      const total = scroller.scrollHeight;
      const scrollable = total - view;
      if (scrollable <= 1 || view === 0) {
        setVisible(false);
        return;
      }
      const height = Math.max(28, Math.round((view * view) / total));
      const top = Math.round((scroller.scrollTop / scrollable) * (view - height));
      thumb.style.height = height + "px";
      thumb.style.transform = "translateY(" + top + "px)";
    };

    const show = () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
      layout();
      setVisible(true);
    };
    const hideSoon = () => {
      if (dragging.current) return;
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setVisible(false), 900);
    };

    const onScroll = () => {
      layout();
      show();
      hideSoon();
    };
    const observer = new ResizeObserver(() => {
      layout();
      if (scroller.scrollHeight <= scroller.clientHeight + 1) setVisible(false);
    });
    observer.observe(scroller);

    const hover = host?.current ?? scroller.parentElement;
    scroller.addEventListener("scroll", onScroll, { passive: true });
    hover?.addEventListener("pointerenter", show);
    hover?.addEventListener("pointerleave", hideSoon);
    layout();
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      hover?.removeEventListener("pointerenter", show);
      hover?.removeEventListener("pointerleave", hideSoon);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    };
  }, [target, host]);

  // Drag: a press that starts in the right strip scrolls, the way grabbing a
  // scrollbar does. Everything else stays a normal click on the row.
  useEffect(() => {
    const scroller = target.current;
    const hover = host?.current ?? scroller?.parentElement;
    if (!scroller || !hover) return;
    let startY = 0;
    let startTop = 0;
    let pointerId = -1;

    const move = (event: PointerEvent) => {
      if (!dragging.current) return;
      const view = scroller.clientHeight;
      const scrollable = scroller.scrollHeight - view;
      const thumbH = thumbRef.current?.offsetHeight ?? 0;
      const span = view - thumbH;
      if (span <= 0) return;
      scroller.scrollTop = startTop + ((event.clientY - startY) / span) * scrollable;
    };
    const up = (event: PointerEvent) => {
      if (!dragging.current) return;
      dragging.current = false;
      hover.releasePointerCapture?.(event.pointerId);
      hover.removeEventListener("pointermove", move);
      hover.removeEventListener("pointerup", up);
      hover.removeEventListener("pointercancel", up);
    };
    const down = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const rect = hover.getBoundingClientRect();
      if (event.clientX < rect.right - GRAB) return;
      if (scroller.scrollHeight <= scroller.clientHeight + 1) return;
      dragging.current = true;
      pointerId = event.pointerId;
      startY = event.clientY;
      startTop = scroller.scrollTop;
      event.preventDefault();
      hover.setPointerCapture?.(pointerId);
      hover.addEventListener("pointermove", move);
      hover.addEventListener("pointerup", up);
      hover.addEventListener("pointercancel", up);
    };

    hover.addEventListener("pointerdown", down);
    return () => {
      hover.removeEventListener("pointerdown", down);
      hover.removeEventListener("pointermove", move);
      hover.removeEventListener("pointerup", up);
      hover.removeEventListener("pointercancel", up);
    };
  }, [target, host]);

  return (
    <div className="lm-scrollbar" data-visible={visible ? "true" : "false"} aria-hidden="true">
      <div className="lm-scrollbar__thumb" ref={thumbRef} />
    </div>
  );
}
