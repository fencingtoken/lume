import { EditorView } from "@codemirror/view";

/**
 * Scroll mapping between the Markdown editor and its rendered preview. Preview
 * blocks carry data-source-line (1-based start line); positions in between are
 * interpolated, so both panes agree on a fractional source line at their top.
 */
export interface SourceAnchor {
  /** 1-based source line (fractional between anchors). */
  line: number;
  /** Offset from the top of the preview's scroll content, in px. */
  top: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Block anchors of a preview, monotonic in both line and offset. */
export function previewAnchors(scroll: HTMLElement, content: HTMLElement): SourceAnchor[] {
  const base = scroll.getBoundingClientRect().top - scroll.scrollTop;
  const raw: SourceAnchor[] = [];
  for (const element of content.querySelectorAll<HTMLElement>("[data-source-line]")) {
    const line = Number(element.dataset.sourceLine);
    if (!Number.isFinite(line) || element.getClientRects().length === 0) continue;
    raw.push({ line, top: element.getBoundingClientRect().top - base });
  }
  raw.sort((a, b) => a.line - b.line || a.top - b.top);
  return monotonic(raw);
}

/** Drops anchors that would make the mapping go backwards (nested blocks). */
export function monotonic(sorted: readonly SourceAnchor[]): SourceAnchor[] {
  const result: SourceAnchor[] = [];
  for (const anchor of sorted) {
    const last = result[result.length - 1];
    if (last && (anchor.line <= last.line || anchor.top < last.top)) continue;
    result.push(anchor);
  }
  return result;
}

function interpolate(
  anchors: readonly SourceAnchor[],
  value: number,
  from: keyof SourceAnchor,
  to: keyof SourceAnchor,
): number {
  if (anchors.length === 0) return 0;
  if (value <= anchors[0][from]) return anchors[0][to];
  for (let index = 0; index < anchors.length - 1; index += 1) {
    const a = anchors[index];
    const b = anchors[index + 1];
    if (value < b[from]) {
      const span = b[from] - a[from];
      const ratio = span > 0 ? (value - a[from]) / span : 0;
      return a[to] + ratio * (b[to] - a[to]);
    }
  }
  return anchors[anchors.length - 1][to];
}

/**
 * Adds the document's start and end so the first and last stretches map too:
 * line 1 sits at the top, the line after the last one at the content end.
 */
export function withBounds(anchors: readonly SourceAnchor[], totalLines: number, contentHeight: number): SourceAnchor[] {
  const list = anchors.slice();
  // Line 1 maps to the very top, so the preview keeps its own top padding
  // when both panes are at the start of the document.
  if (list.length === 0 || list[0].line > 1) list.unshift({ line: 1, top: 0 });
  else list[0] = { line: 1, top: 0 };
  const last = list[list.length - 1];
  const endLine = Math.max(totalLines + 1, last.line + 1);
  if (contentHeight > last.top) list.push({ line: endLine, top: contentHeight });
  return monotonic(list);
}

/** Preview offset for a fractional source line. */
export function topForLine(anchors: readonly SourceAnchor[], line: number): number {
  return interpolate(anchors, line, "line", "top");
}

/** Fractional source line at a preview offset. */
export function lineForTop(anchors: readonly SourceAnchor[], top: number): number {
  return interpolate(anchors, top, "top", "line");
}

/** Document top of the editor, in the scroller's content coordinates. */
function documentOffset(view: EditorView): number {
  const scroller = view.scrollDOM;
  return view.documentTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/** Fractional source line at the top of the editor viewport. */
export function editorTopLine(view: EditorView): number {
  const y = view.scrollDOM.scrollTop - documentOffset(view);
  if (y <= 0) return 1;
  const block = view.lineBlockAtHeight(y);
  const line = view.state.doc.lineAt(block.from).number;
  const endLine = view.state.doc.lineAt(block.to).number;
  const fraction = block.height > 0 ? clamp((y - block.top) / block.height, 0, 1) : 0;
  return line + fraction * (endLine - line + 1);
}

/** Scrolls the editor so the fractional source line sits `inset` px below its top. */
export function scrollEditorToLine(view: EditorView, line: number, inset = 0): void {
  const doc = view.state.doc;
  const number = clamp(Math.floor(line), 1, doc.lines);
  const block = view.lineBlockAt(doc.line(number).from);
  const blockStart = doc.lineAt(block.from).number;
  const blockLines = doc.lineAt(block.to).number - blockStart + 1;
  const fraction = clamp((line - blockStart) / blockLines, 0, 1);
  view.scrollDOM.scrollTop = documentOffset(view) + block.top + fraction * block.height - inset;
}

/** Puts the cursor at the start of a line, scrolls it near the top and focuses. */
export function revealEditorLine(view: EditorView, line: number): void {
  const doc = view.state.doc;
  const target = doc.line(clamp(Math.trunc(line), 1, doc.lines));
  view.dispatch({
    selection: { anchor: target.from },
    effects: EditorView.scrollIntoView(target.from, { y: "start", yMargin: 28 }),
  });
  view.focus();
}

/** True when an element is scrolled to (within 1px of) its end. */
export function atScrollEnd(element: HTMLElement): boolean {
  return element.scrollHeight - element.clientHeight - element.scrollTop <= 1;
}
