import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

/** Editor share of the Split layout, persisted per window. */
const RATIO_KEY = "lume.markdown.splitRatio";
export const MD_SPLIT_MIN = 0.25;
export const MD_SPLIT_MAX = 0.75;
/** Below this width Split shows the editor alone. */
export const MD_SPLIT_NARROW = 640;

export const clampEditorRatio = (value: number) =>
  Number.isFinite(value) ? Math.min(MD_SPLIT_MAX, Math.max(MD_SPLIT_MIN, value)) : 0.5;

function windowLabel(): string {
  try {
    const internals = (window as unknown as {
      __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } };
    }).__TAURI_INTERNALS__;
    return internals?.metadata?.currentWindow?.label ?? "main";
  } catch {
    return "main";
  }
}

const storageKey = () => RATIO_KEY + ":" + windowLabel();

export function readEditorRatio(): number {
  try {
    const raw = Number.parseFloat(window.localStorage.getItem(storageKey()) ?? "");
    return Number.isFinite(raw) ? clampEditorRatio(raw) : 0.5;
  } catch {
    return 0.5;
  }
}

function persistEditorRatio(value: number): void {
  try {
    window.localStorage.setItem(storageKey(), clampEditorRatio(value).toFixed(3));
  } catch {
    // Best effort, like the viewer split ratio.
  }
}

const percent = (ratio: number) => (ratio * 100).toFixed(2) + "%";

/**
 * Split layout state: the container (measured for the narrow fallback), the
 * editor share and the divider. A drag writes the live share to the DOM and
 * commits once on release, like the shell's split divider.
 */
export function useMarkdownSplit() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [ratio, setRatio] = useState(readEditorRatio);
  const [narrow, setNarrow] = useState(false);
  const [dragging, setDragging] = useState(false);
  const ratioRef = useRef(ratio);
  ratioRef.current = ratio;
  const disposeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!container) return;
    const measure = () => setNarrow(container.clientWidth > 0 && container.clientWidth < MD_SPLIT_NARROW);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);

  useEffect(() => () => disposeRef.current?.(), []);

  const commit = useCallback((value: number) => {
    const next = clampEditorRatio(value);
    setRatio(next);
    persistEditorRatio(next);
  }, []);

  // Pointer capture keeps the drag on the divider (features may not import
  // the shell's trackPointerDrag); moves are coalesced to one per frame and
  // written to the DOM, and the share is committed once on release.
  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !container) return;
      event.preventDefault();
      const handle = event.currentTarget;
      const pointerId = event.pointerId;
      handle.setPointerCapture(pointerId);
      let live = ratioRef.current;
      let frame = 0;
      let lastX = event.clientX;
      setDragging(true);
      const apply = () => {
        frame = 0;
        const rect = container.getBoundingClientRect();
        if (rect.width <= 0) return;
        live = clampEditorRatio((lastX - rect.left) / rect.width);
        container.style.setProperty("--md-split-editor", percent(live));
      };
      const move = (moveEvent: PointerEvent) => {
        lastX = moveEvent.clientX;
        if (frame === 0) frame = window.requestAnimationFrame(apply);
      };
      const dispose = () => {
        if (frame !== 0) window.cancelAnimationFrame(frame);
        frame = 0;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        window.removeEventListener("blur", end);
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
        disposeRef.current = null;
      };
      function end() {
        if (frame !== 0) {
          window.cancelAnimationFrame(frame);
          apply();
        }
        dispose();
        setDragging(false);
        commit(live);
      }
      disposeRef.current?.();
      disposeRef.current = dispose;
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
      window.addEventListener("blur", end);
    },
    [container, commit],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 0.1 : 0.02;
      if (event.key === "ArrowLeft") commit(ratioRef.current - step);
      else if (event.key === "ArrowRight") commit(ratioRef.current + step);
      else if (event.key === "Home") commit(MD_SPLIT_MIN);
      else if (event.key === "End") commit(MD_SPLIT_MAX);
      else return;
      event.preventDefault();
    },
    [commit],
  );

  return {
    containerRef: setContainer,
    container,
    narrow,
    dragging,
    ratio,
    style: { "--md-split-editor": percent(ratio) } as Record<string, string>,
    dividerProps: {
      role: "separator" as const,
      tabIndex: 0,
      "aria-orientation": "vertical" as const,
      "aria-valuemin": Math.round(MD_SPLIT_MIN * 100),
      "aria-valuemax": Math.round(MD_SPLIT_MAX * 100),
      "aria-valuenow": Math.round(ratio * 100),
      onPointerDown,
      onKeyDown,
      onDoubleClick: () => commit(0.5),
    },
  };
}