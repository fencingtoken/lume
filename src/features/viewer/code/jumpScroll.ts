import { EditorSelection, type SelectionRange, type StateEffect } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { EASE, MOTION, prefersReducedMotion } from "@/lib/motion";

/**
 * Same-file jumps (go to line, outline symbol, same-file definition, Go Back /
 * Forward). The selection and the anchor flash land at once; only the scroll
 * catches up. Targets within JUMP_SMOOTH_VIEWPORTS viewport heights glide for
 * MOTION.jumpScroll so the reader sees which way the text moved; farther
 * targets cut instantly. Wheel, pointer or key input stops a glide where it is,
 * and a new jump starts from the current position.
 */
export const JUMP_SMOOTH_VIEWPORTS = 2;

export type JumpKind = "smooth" | "instant";

/** cubic-bezier(x1, y1, x2, y2) as a function of time, for rAF-driven motion. */
function bezier(curve: string): (t: number) => number {
  const values = curve.match(/-?[\d.]+/g)?.map(Number) ?? [];
  const [x1, y1, x2, y2] = values.length === 4 ? values : [0.16, 1, 0.3, 1];
  const sample = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  const slope = (a: number, b: number, t: number) => 3 * (1 - 3 * b + 3 * a) * t * t + 2 * (3 * b - 6 * a) * t + 3 * a;
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i += 1) {
      const error = sample(x1, x2, t) - x;
      const d = slope(x1, x2, t);
      if (Math.abs(error) < 1e-4 || Math.abs(d) < 1e-6) break;
      t -= error / d;
    }
    return sample(y1, y2, Math.min(1, Math.max(0, t)));
  };
}

const ease = bezier(EASE.emphasized);
const running = new WeakMap<EditorView, () => void>();
const shown = new WeakMap<EditorView, boolean>();

/**
 * Tracks whether the editor has been on screen since before the current task.
 * IntersectionObserver reports a frame late, so a viewer that was just shown
 * (tab switch, cross-file open into a cached viewer) still counts as hidden
 * and its line target cuts instantly; only a jump inside a visible document
 * glides.
 */
export const jumpScrollTracker = ViewPlugin.define((view) => {
  if (typeof IntersectionObserver === "undefined") {
    shown.set(view, true);
    return {};
  }
  const observer = new IntersectionObserver((entries) => {
    const entry = entries[entries.length - 1];
    if (entry) shown.set(view, entry.isIntersecting);
  });
  observer.observe(view.dom);
  return { destroy: () => observer.disconnect() };
});

/** Stop a running glide on this view (leaves the scroll where it is). */
export function cancelJumpScroll(view: EditorView): void {
  running.get(view)?.();
}

/** scrollTop that centres the line holding pos, clamped to the scroll range. */
function centredScrollTop(view: EditorView, pos: number): number {
  const scroller = view.scrollDOM;
  const block = view.lineBlockAt(pos);
  const docTop = view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
  const target = docTop + block.top + block.height / 2 - scroller.clientHeight / 2;
  return Math.max(0, Math.min(target, scroller.scrollHeight - scroller.clientHeight));
}

/**
 * Apply a jump's selection and effects now and bring the range to the centre
 * of the view, smoothly when it is near. Returns how the scroll was done.
 */
export function jumpTo(view: EditorView, range: SelectionRange, effects: StateEffect<unknown>[]): JumpKind {
  cancelJumpScroll(view);
  const scroller = view.scrollDOM;
  const selection = EditorSelection.create([range]);
  const finish = () => EditorView.scrollIntoView(range, { y: "center", yMargin: 40 });
  const start = scroller.scrollTop;
  const height = scroller.clientHeight;
  const target = height > 0 ? centredScrollTop(view, range.head) : start;
  const far = Math.abs(target - start) > JUMP_SMOOTH_VIEWPORTS * height;
  if (height === 0 || far || shown.get(view) !== true || prefersReducedMotion() || Math.abs(target - start) < 1) {
    view.dispatch({ selection, effects: [finish(), ...effects] });
    view.dom.dataset.jump = "instant";
    return "instant";
  }
  view.dispatch({ selection, effects });
  view.dom.dataset.jump = "smooth";
  const began = performance.now();
  let frame = 0;
  const stop = () => {
    window.cancelAnimationFrame(frame);
    scroller.removeEventListener("wheel", stop);
    scroller.removeEventListener("pointerdown", stop);
    scroller.removeEventListener("touchstart", stop);
    view.dom.removeEventListener("keydown", stop, true);
    if (running.get(view) === stop) running.delete(view);
  };
  const step = (now: number) => {
    if (!view.dom.isConnected) {
      stop();
      return;
    }
    const progress = Math.min(1, (now - began) / MOTION.jumpScroll);
    scroller.scrollTop = start + (target - start) * ease(progress);
    if (progress < 1) {
      frame = window.requestAnimationFrame(step);
      return;
    }
    stop();
    // Heights estimated before the glide may have been measured on the way.
    if (view.dom.isConnected) view.dispatch({ effects: finish() });
  };
  scroller.addEventListener("wheel", stop, { passive: true });
  scroller.addEventListener("pointerdown", stop);
  scroller.addEventListener("touchstart", stop, { passive: true });
  view.dom.addEventListener("keydown", stop, true);
  running.set(view, stop);
  frame = window.requestAnimationFrame(step);
  return "smooth";
}
