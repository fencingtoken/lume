import { MOTION, prefersReducedMotion, waitForAnimations } from "@/lib/motion";
import "./images.css";

/** How long the Undo toast stays when the pointer is not over it. */
const TOAST_LIFETIME_MS = 8000;

export interface AssetToastOptions {
  message: string;
  /** Hover text with the full path. */
  detail?: string;
  /** Omitted together with onUndo for a plain error toast. */
  undoLabel?: string;
  closeLabel: string;
  /** The editor: the toast goes into its notice slot, else over its bottom edge. */
  anchor: HTMLElement;
  /** Client Y of the inserted text: the toast moves to the top edge when it would cover it. */
  avoidY?: number;
  onUndo?: () => void;
  /** Error toasts use role="alert". */
  error?: boolean;
}

let dismissCurrent: (() => void) | null = null;

/** Close the visible asset toast, if any (e.g. when its editor goes away). */
export function dismissAssetToast(): void {
  dismissCurrent?.();
}

/** The in-flow strip MarkdownViewer reserves between the insert toolbar and the editor. */
function noticeSlot(anchor: HTMLElement): HTMLElement | null {
  return anchor.closest(".md-split__editor")?.querySelector<HTMLElement>("[data-md-notice-slot]") ?? null;
}

/**
 * Framework-free notice with an Undo button for an inserted image or file.
 * Normally a full-width strip in the editor's notice slot, so the editor
 * shrinks instead of being covered. Without a slot it falls back to a fixed
 * .app-toast over the editor, moved to the top edge when it would cover
 * avoidY. One at a time: a newer insert replaces it. Returns a dismiss function.
 */
export function showAssetToast(options: AssetToastOptions): () => void {
  dismissCurrent?.();
  const slot = noticeSlot(options.anchor);
  const layer = document.createElement("div");
  if (slot) {
    layer.className = "md-asset-strip";
  } else {
    layer.className = "md-asset-toast-layer";
    const rect = options.anchor.getBoundingClientRect();
    const fallback = rect.width === 0 && rect.height === 0;
    layer.style.left = (fallback ? window.innerWidth / 2 : rect.left + rect.width / 2) + "px";
    const atTop = !fallback && options.avoidY !== undefined && options.avoidY > rect.top + rect.height / 2;
    if (atTop) layer.style.top = rect.top + 16 + "px";
    else layer.style.bottom = (fallback ? 48 : Math.max(16, window.innerHeight - rect.bottom + 16)) + "px";
  }

  const toast = document.createElement("div");
  toast.className = slot ? "md-asset-toast md-asset-toast--strip" : "app-toast md-asset-toast";
  if (options.error) toast.classList.add("is-error");
  toast.setAttribute("role", options.error ? "alert" : "status");
  if (!options.error) toast.setAttribute("aria-live", "polite");
  toast.dataset.mdAssetToast = "";
  const text = document.createElement("span");
  text.className = "app-toast__text md-asset-toast__text";
  text.textContent = options.message;
  if (options.detail) text.title = options.detail;
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "md-asset-toast__undo";
  undo.textContent = options.undoLabel ?? "";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "app-toast__close";
  close.setAttribute("aria-label", options.closeLabel);
  close.textContent = "×";
  toast.append(text);
  if (options.onUndo) toast.append(undo);
  toast.append(close);
  layer.append(toast);
  (slot ?? document.body).append(layer);

  let timer: number | null = null;
  let closed = false;
  const stopTimer = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };
  const startTimer = () => {
    stopTimer();
    timer = window.setTimeout(dismiss, TOAST_LIFETIME_MS);
  };
  function dismiss() {
    if (closed) return;
    closed = true;
    stopTimer();
    if (dismissCurrent === dismiss) dismissCurrent = null;
    if (prefersReducedMotion()) {
      layer.remove();
      return;
    }
    toast.classList.add("is-leaving");
    void waitForAnimations(toast, { timeoutMs: MOTION.fast }).then(() => layer.remove());
  }
  undo.addEventListener("click", () => {
    dismiss();
    options.onUndo?.();
  });
  close.addEventListener("click", dismiss);
  toast.addEventListener("pointerenter", stopTimer);
  toast.addEventListener("pointerleave", startTimer);
  toast.addEventListener("focusin", stopTimer);
  toast.addEventListener("focusout", startTimer);
  startTimer();
  dismissCurrent = dismiss;
  return dismiss;
}
