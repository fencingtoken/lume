import { Transaction, countColumn } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/*
 * The floating toolbar (.code-toolbar, top-right of .code-root) sits over the
 * first rows of the document. Instead of a permanent strip above line 1, this
 * plugin checks whether the first rows, laid out with the normal 6px top
 * padding and scrolled to the top, would reach into the toolbar's rectangle.
 * Only then does .code-root get data-toolbar-clear="true" and code.css moves
 * the text below the toolbar. The JSON tree header gets the same check from
 * watchJsonHeadClearance (data-json-toolbar-clear, json.css), driven by its
 * own ResizeObserver so it never depends on the editor being measured.
 *
 * Geometry is read only inside CodeMirror's measure cycle. The decision never
 * depends on hover (the faded-out toolbar keeps its layout box), it is made
 * again only when the file is (re)loaded or the width, font, wrapping or
 * toolbar width changes, and typing can add the strip but never removes it.
 * The padding is not animated: CodeMirror reads it in the same frame, so the
 * gutter and the scroll anchor move with the text.
 */

/** .cm-content top padding without the toolbar strip (codeTheme). */
const BASE_PADDING = 6;
/** JSON tree header: top and right padding beside the toolbar (json.css). */
const HEAD_PADDING = 14;
/** .cm-line left padding (codeTheme); used for off-screen estimates. */
const LINE_PADDING_LEFT = 14;
/** Text closer than this to the toolbar's left edge counts as covered. */
const GAP = 6;
/** The toolbar is ~34px tall: only the first few lines can reach it. */
const MAX_LINES = 6;

/**
 * full: decide again (open, reload, external replace).
 * grow: user edit; may add the strip, never drops it under the caret.
 * key: geometry changed; decide again only if width, font, wrap or toolbar changed.
 */
type Mode = "full" | "grow" | "key";
const RANK: Record<Mode, number> = { key: 0, grow: 1, full: 2 };

interface ToolbarBox {
  left: number;
  top: number;
  bottom: number;
}

interface JsonHead {
  clear: boolean;
  reserve: number;
}

interface Measured {
  root: HTMLElement;
  key: string;
  clear: boolean;
}

/** The toolbar's box relative to .code-root, or null when it is not shown. */
function toolbarBox(toolbar: HTMLElement | null, rootRect: DOMRect): ToolbarBox | null {
  if (!toolbar) return null;
  const rect = toolbar.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  // The "Saving…" / "Saved" pill comes and goes; it must not move the text.
  let transient = 0;
  for (const pill of toolbar.querySelectorAll<HTMLElement>(".code-save-state")) {
    transient += pill.getBoundingClientRect().width;
  }
  // offsetTop ignores the hidden state's translateY, so hover cannot matter.
  const top = toolbar.offsetTop;
  return { left: rect.left - rootRect.left + transient, top, bottom: top + toolbar.offsetHeight };
}

/** Right edge (root coordinates, scrollLeft 0) of the last row of a line. */
function lineEnd(view: EditorView, from: number, to: number, text: string, contentLeft: number, offsetX: number): number {
  if (to === from) return contentLeft;
  const coords = view.coordsAtPos(to, -1);
  const rendered = coords ? coords.right + offsetX : -Infinity;
  if (view.lineWrapping && coords) return rendered;
  // Long unwrapped lines are only partly drawn: estimate from the columns too.
  const estimate = contentLeft + LINE_PADDING_LEFT + countColumn(text, view.state.tabSize) * view.defaultCharacterWidth;
  return Math.max(rendered, view.lineWrapping ? contentLeft : estimate);
}

/** Whether the first rows, scrolled to the top, would run under the toolbar. */
function editorCovered(view: EditorView, rootRect: DOMRect, box: ToolbarBox, lineHeight: number): boolean {
  const scroller = view.scrollDOM;
  const scrollRect = scroller.getBoundingClientRect();
  const content = view.contentDOM.getBoundingClientRect();
  const offsetX = scroller.scrollLeft - rootRect.left;
  const docTop = content.top + scroller.scrollTop - rootRect.top + BASE_PADDING;
  const contentLeft = content.left + offsetX;
  const contentRight = Math.min(content.right + offsetX, scrollRect.right - rootRect.left);
  const doc = view.state.doc;
  for (let n = 1; n <= Math.min(doc.lines, MAX_LINES); n++) {
    const line = doc.line(n);
    const block = view.lineBlockAt(line.from);
    const top = docTop + block.top;
    if (top >= box.bottom) break;
    const rows = view.lineWrapping ? Math.max(1, Math.round(block.height / lineHeight)) : 1;
    const rowHeight = rows === 1 ? block.height : lineHeight;
    for (let row = 0; row < rows; row++) {
      const rowTop = top + row * rowHeight;
      if (rowTop >= box.bottom) break;
      if (rowTop + rowHeight <= box.top) continue;
      // A wrapped row before the last one fills the whole width.
      const right = row < rows - 1 ? contentRight : lineEnd(view, line.from, line.to, line.text, contentLeft, offsetX);
      if (right > box.left - GAP) return true;
    }
  }
  return false;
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

class ToolbarClearance {
  private mode: Mode | null = null;
  private key = "";
  private clear = false;
  private toolbar: HTMLElement | null = null;
  private readonly resize: ResizeObserver | null;
  // One keyed request: CodeMirror replaces a pending one instead of queueing
  // a second, and a dropped request never blocks the next schedule.
  private readonly request = {
    key: this,
    read: (view: EditorView) => this.read(view),
    write: (measured: Measured | null, view: EditorView) => this.write(measured, view),
  };

  constructor(private readonly view: EditorView) {
    // Toolbar width (Save, JSON tools, notice hides it) and the content box:
    // CodeMirror only watches the scroller's size, so a code font change (a
    // CSS variable on .code-root) shows up only here.
    this.resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.schedule("key"));
    this.resize?.observe(view.contentDOM);
    this.schedule("full");
  }

  update(update: ViewUpdate) {
    if (update.docChanged) {
      const edited = update.transactions.some((tr) => tr.annotation(Transaction.userEvent) !== undefined);
      this.schedule(edited ? "grow" : "full");
    } else if (update.geometryChanged || update.transactions.some((tr) => tr.reconfigured)) {
      this.schedule("key");
    }
  }

  destroy() {
    this.resize?.disconnect();
    this.mode = null;
  }

  private schedule(mode: Mode) {
    const pending = this.mode;
    this.mode = pending && RANK[pending] >= RANK[mode] ? pending : mode;
    this.view.requestMeasure(this.request);
  }

  private read(view: EditorView): Measured | null {
    const root = view.dom.closest<HTMLElement>(".code-root");
    if (!root) return null;
    const rootRect = root.getBoundingClientRect();
    const toolbar = root.querySelector<HTMLElement>(":scope > .code-toolbar");
    this.observe(toolbar);
    const box = root.dataset.notice === "true" ? null : toolbarBox(toolbar, rootRect);
    // CodeMirror's text metrics can lag a font change; the computed font cannot.
    const font = getComputedStyle(view.contentDOM);
    const key = [
      view.scrollDOM.clientWidth,
      font.fontSize,
      font.fontFamily,
      view.lineWrapping,
      box ? Math.round(box.left) : "none",
    ].join("|");
    const lineHeight = parseFloat(font.lineHeight) || view.defaultLineHeight;
    const clear = box ? editorCovered(view, rootRect, box, lineHeight) : false;
    return { root, key, clear };
  }

  private write(measured: Measured | null, view: EditorView) {
    // A schedule() that landed between this read and write already consumed
    // its mode here; treat a bare follow-up as a geometry check.
    const mode = this.mode ?? "key";
    this.mode = null;
    if (!measured) return;
    const { root, key } = measured;
    const decide = mode === "full" || key !== this.key;
    this.key = key;
    if (decide) {
      this.clear = measured.clear;
    } else if (mode === "grow") {
      this.clear ||= measured.clear;
    }
    const value = String(this.clear);
    if (root.dataset.toolbarClear === value) return;
    root.dataset.toolbarClear = value;
    // One more pass so CodeMirror reads the new padding in this same frame:
    // the gutter and the scroll anchor follow the text before it is painted.
    view.requestMeasure({ read: () => null });
  }

  private observe(toolbar: HTMLElement | null) {
    if (toolbar === this.toolbar) return;
    if (this.toolbar) this.resize?.unobserve(this.toolbar);
    if (toolbar) this.resize?.observe(toolbar);
    this.toolbar = toolbar;
  }
}

/** Moves line 1 below the floating toolbar only when the toolbar would cover it. */
export const toolbarClearance = ViewPlugin.fromClass(ToolbarClearance);
