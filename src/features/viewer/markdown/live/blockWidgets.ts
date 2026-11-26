import { WidgetType, type EditorView } from "@codemirror/view";
import { renderMarkdown } from "@/features/viewer/markdown/markdown";
import { attachMermaid } from "@/features/viewer/markdown/mermaid";
import { resolveImageSource } from "@/features/viewer/markdown/paths";
import { useAppStore } from "@/store/appStore";
import { cellOffset } from "./tableModel";
import type { LiveConfig } from "./config";
import { revealKeepingLine } from "./reveal";
import { EditorSelection } from "@codemirror/state";

/**
 * Block widgets: tables, Mermaid and "$$" math render through the preview's
 * own markdown pipeline (same HTML, same CSS), images as thumbnails under
 * their line. Rendered HTML is cached by source.
 */

export type BlockKind = "table" | "mermaid" | "math";

const htmlCache = new Map<string, string>();
const HTML_CACHE_LIMIT = 120;

function renderBlock(source: string, config: LiveConfig): string {
  const lang = useAppStore.getState().settings.language;
  const key = lang + "\u0000" + config.filePath + "\u0000" + source;
  const cached = htmlCache.get(key);
  if (cached !== undefined) {
    htmlCache.delete(key);
    htmlCache.set(key, cached);
    return cached;
  }
  let html = "";
  try {
    html = renderMarkdown(source, { lang, basePath: config.filePath, workspacePath: config.workspacePath }).html;
  } catch {
    html = "";
  }
  if (htmlCache.size >= HTML_CACHE_LIMIT) htmlCache.delete(htmlCache.keys().next().value as string);
  htmlCache.set(key, html);
  return html;
}

const mermaidDetach = new WeakMap<HTMLElement, () => void>();
const resizeObservers = new WeakMap<HTMLElement, ResizeObserver>();

function observeSize(dom: HTMLElement, view: EditorView): void {
  if (typeof ResizeObserver === "undefined") return;
  let last = -1;
  const observer = new ResizeObserver(() => {
    const height = dom.offsetHeight;
    if (height === last) return;
    last = height;
    view.requestMeasure();
  });
  observer.observe(dom);
  resizeObservers.set(dom, observer);
}

/** Moves the cursor into the source of a block widget (and so reveals it). */
function revealAt(view: EditorView, dom: HTMLElement, event: MouseEvent, kind: BlockKind): void {
  const start = view.posAtDOM(dom);
  const doc = view.state.doc;
  let pos = start;
  if (kind === "table") {
    const cell = (event.target as Element | null)?.closest?.("th, td") as HTMLTableCellElement | null;
    const row = cell?.parentElement as HTMLTableRowElement | null;
    if (cell && row) {
      const inHead = row.parentElement?.tagName === "THEAD";
      const body = row.parentElement?.children ? Array.prototype.indexOf.call(row.parentElement.children, row) : 0;
      const lineNo = doc.lineAt(start).number + (inHead ? 0 : body + 2);
      if (lineNo <= doc.lines) {
        const line = doc.line(lineNo);
        pos = line.from + cellOffset(line.text, cell.cellIndex);
      }
    }
  } else {
    const first = doc.lineAt(start);
    pos = first.number < doc.lines ? doc.line(first.number + 1).from : first.to;
  }
  // Anchor on the clicked line so the revealed source appears where the user clicked.
  const target = Math.min(pos, doc.length);
  revealKeepingLine(view, doc.lineAt(target).from, EditorSelection.single(target), event.clientY);
}

export class BlockPreviewWidget extends WidgetType {
  constructor(readonly kind: BlockKind, readonly source: string, readonly config: LiveConfig, readonly lines: number) {
    super();
  }
  eq(other: BlockPreviewWidget): boolean {
    return other.kind === this.kind && other.source === this.source && other.config.filePath === this.config.filePath;
  }
  get estimatedHeight(): number {
    if (this.kind === "table") return 44 + this.lines * 38;
    return this.kind === "mermaid" ? 260 : 72;
  }
  toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement("div");
    dom.className = "cm-md-block md-content cm-md-block--" + this.kind;
    dom.innerHTML = renderBlock(this.source, this.config);
    if (this.kind === "mermaid") mermaidDetach.set(dom, attachMermaid(dom));
    dom.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (link && (event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      revealAt(view, dom, event, this.kind);
    });
    // Links inside the rendered block never navigate the WebView.
    dom.addEventListener("click", (event) => {
      if ((event.target as Element | null)?.closest?.("a")) event.preventDefault();
    });
    observeSize(dom, view);
    return dom;
  }
  destroy(dom: HTMLElement): void {
    mermaidDetach.get(dom)?.();
    resizeObservers.get(dom)?.disconnect();
  }
  ignoreEvent(): boolean {
    return true;
  }
}

export interface ImageRef {
  src: string;
  alt: string;
}

/** Thumbnails of the images on one line, shown under that line. */
export class ImagesWidget extends WidgetType {
  constructor(readonly images: readonly ImageRef[], readonly config: LiveConfig) {
    super();
  }
  eq(other: ImagesWidget): boolean {
    return (
      other.config.filePath === this.config.filePath &&
      other.images.length === this.images.length &&
      other.images.every((image, i) => image.src === this.images[i].src && image.alt === this.images[i].alt)
    );
  }
  get estimatedHeight(): number {
    return 180;
  }
  toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement("div");
    dom.className = "cm-md-images";
    for (const image of this.images) {
      const resolved = resolveImageSource(image.src, this.config.filePath, this.config.workspacePath, this.config.toUrl);
      if (!resolved.src) continue;
      const figure = document.createElement("span");
      figure.className = "cm-md-thumb";
      const img = document.createElement("img");
      img.alt = image.alt;
      img.decoding = "async";
      img.draggable = false;
      img.src = resolved.src;
      img.addEventListener("load", () => view.requestMeasure());
      img.addEventListener("error", () => {
        figure.classList.add("is-broken");
        figure.textContent = image.alt || image.src;
        view.requestMeasure();
      });
      figure.append(img);
      dom.append(figure);
    }
    dom.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const pos = view.posAtDOM(dom);
      view.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
      view.focus();
    });
    return dom;
  }
  ignoreEvent(): boolean {
    return true;
  }
}
