/*
 * The floating toolbar (.code-toolbar, top-right of .code-root) reserves no
 * room above the code: it shows only near the pointer (hooks/useToolbarReveal).
 * The JSON tree header is different: it is a row of controls that must stay
 * clickable while the toolbar is up, so watchJsonHeadClearance keeps its right
 * end clear of the toolbar (data-json-toolbar-clear, json.css), driven by its
 * own ResizeObserver so it never depends on the editor being measured.
 */

/** JSON tree header: top and right padding beside the toolbar (json.css). */
const HEAD_PADDING = 14;
/** Controls closer than this to the toolbar's left edge count as covered. */
const GAP = 6;

interface ToolbarBox {
  left: number;
  top: number;
  bottom: number;
}

interface JsonHead {
  clear: boolean;
  reserve: number;
}

/** The toolbar's box relative to .code-root, or null when it is not shown. */
function toolbarBox(toolbar: HTMLElement | null, rootRect: DOMRect): ToolbarBox | null {
  if (!toolbar) return null;
  const rect = toolbar.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  // The "Saving…" / "Saved" pill comes and goes; it must not move the header.
  let transient = 0;
  for (const pill of toolbar.querySelectorAll<HTMLElement>(".code-save-state")) {
    transient += pill.getBoundingClientRect().width;
  }
  // offsetTop ignores the hidden state's translateY, so hover cannot matter.
  const top = toolbar.offsetTop;
  return { left: rect.left - rootRect.left + transient, top, bottom: top + toolbar.offsetHeight };
}

/**
 * The JSON tree header row. reserve keeps its right end clear of the toolbar;
 * clear means the row does not fit beside the toolbar and moves below it.
 */
function jsonHead(head: HTMLElement, rootRect: DOMRect, box: ToolbarBox | null): JsonHead {
  if (!box) return { clear: false, reserve: HEAD_PADDING };
  const headRect = head.getBoundingClientRect();
  const headLeft = headRect.left - rootRect.left;
  const reserve = Math.max(HEAD_PADDING, Math.ceil(headRect.right - rootRect.left - box.left + GAP));
  const style = getComputedStyle(head);
  const gap = parseFloat(style.columnGap) || 0;
  let need = parseFloat(style.paddingLeft) || 0;
  let rowHeight = 0;
  let count = 0;
  for (const child of head.children) {
    const rect = child.getBoundingClientRect();
    if (rect.width === 0) continue;
    need += rect.width;
    rowHeight = Math.max(rowHeight, rect.height);
    count++;
  }
  need += gap * Math.max(0, count - 1);
  const rowTop = headRect.top - rootRect.top + HEAD_PADDING;
  const overlaps = rowTop < box.bottom && rowTop + rowHeight > box.top;
  return { clear: overlaps && need > box.left - GAP - headLeft, reserve };
}

/**
 * Keeps the JSON tree header clear of the floating toolbar. Observes the tree
 * box (width), the toolbar (its width; a notice hides it) and the header's
 * items. ResizeObserver callbacks run after layout and before paint, so the
 * first frame is already right and reading geometry forces no extra layout.
 * Only elements deeper than or beside the header are observed: the header's
 * own height changes with the padding written here.
 */
export function watchJsonHeadClearance(head: HTMLElement): () => void {
  const root = head.closest<HTMLElement>(".code-root");
  const tree = head.parentElement;
  if (!root || !tree || typeof ResizeObserver === "undefined") return () => {};
  const toolbar = root.querySelector<HTMLElement>(":scope > .code-toolbar");
  const apply = () => {
    const rootRect = root.getBoundingClientRect();
    // A hidden cached viewer keeps its last state until it is shown again.
    if (rootRect.width === 0 || !head.isConnected) return;
    const box = root.dataset.notice === "true" ? null : toolbarBox(toolbar, rootRect);
    const next = jsonHead(head, rootRect, box);
    const clear = String(next.clear);
    if (root.dataset.jsonToolbarClear !== clear) root.dataset.jsonToolbarClear = clear;
    const reserve = next.reserve + "px";
    if (root.style.getPropertyValue("--code-toolbar-reserve") !== reserve) {
      root.style.setProperty("--code-toolbar-reserve", reserve);
    }
  };
  const observer = new ResizeObserver(apply);
  observer.observe(tree);
  if (toolbar) observer.observe(toolbar);
  for (const child of head.children) observer.observe(child);
  return () => {
    observer.disconnect();
    delete root.dataset.jsonToolbarClear;
    root.style.removeProperty("--code-toolbar-reserve");
  };
}
