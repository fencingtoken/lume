import type { EditorState, Range } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { translate } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { CheckboxWidget, CodeLabelWidget, HrWidget, ListMarkerWidget, MathWidget } from "./widgets";

/**
 * Inline live preview: hides Markdown markup and styles what it marks, for
 * the visible ranges only. Markup reappears for the element (inline) or the
 * line (headings, quotes, list markers) the selection touches. Replaced text
 * is simply absent from the DOM, so assistive tech reads the rendered text in
 * document order; widgets that only decorate are aria-hidden.
 */

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

// Hidden markup stays in the DOM as a display:none mark. A replace decoration
// would make CodeMirror insert widget buffers there, and those add a line
// break opportunity (e.g. before a CJK full stop that follows "**").
const HIDE = Decoration.mark({ class: "cm-md-hidden" });
const markCache = new Map<string, Decoration>();
const lineCache = new Map<string, Decoration>();

function mark(cls: string): Decoration {
  let deco = markCache.get(cls);
  if (!deco) markCache.set(cls, (deco = Decoration.mark({ class: cls })));
  return deco;
}

function lineClass(cls: string): Decoration {
  let deco = lineCache.get(cls);
  if (!deco) lineCache.set(cls, (deco = Decoration.line({ class: cls })));
  return deco;
}

const HR = new HrWidget();
/** Lines made only of images, optionally wrapped in links ("[![a](b)](c)"). */
const IMAGE_ONLY_LINE = /^\s*(?:>\s*)*(?:(?:\[\s*)?!\[[^\]]*\]\([^)]*\)(?:\s*\]\([^)]*\))?\s*)+$/;
const LIST_INDENT = 1.6;

function unwrap(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
}

function listDepth(node: SyntaxNode): number {
  let depth = -1;
  for (let at: SyntaxNode | null = node; at; at = at.parent) {
    if (at.name === "BulletList" || at.name === "OrderedList") depth++;
  }
  return Math.max(0, depth);
}

class Builder {
  readonly out: Range<Decoration>[] = [];
  private readonly activeLines = new Map<number, boolean>();
  readonly state: EditorState;
  readonly taskLabel: string;

  constructor(state: EditorState) {
    this.state = state;
    this.taskLabel = translate(useAppStore.getState().settings.language, "markdown.live.task");
  }

  touches(from: number, to: number): boolean {
    return this.state.selection.ranges.some((range) => range.from <= to && range.to >= from);
  }

  /** Whole-line touch test for the lines a block node covers. */
  touchesLines(from: number, to: number): boolean {
    const doc = this.state.doc;
    const first = doc.lineAt(from);
    const last = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to);
    return this.touches(first.from, last.to);
  }

  lineActive(pos: number): boolean {
    const line = this.state.doc.lineAt(pos);
    let active = this.activeLines.get(line.number);
    if (active === undefined) {
      active = this.touches(line.from, line.to);
      this.activeLines.set(line.number, active);
    }
    return active;
  }

  hide(from: number, to: number): void {
    if (from < to) this.out.push(HIDE.range(from, to));
  }

  mark(from: number, to: number, cls: string): void {
    if (from < to) this.out.push(mark(cls).range(from, to));
  }

  line(pos: number, cls: string): void {
    this.out.push(lineClass(cls).range(this.state.doc.lineAt(pos).from));
  }

  /** Line classes for the lines of [from, to] that fall inside [clipFrom, clipTo]. */
  lines(from: number, to: number, clipFrom: number, clipTo: number, cls: string, edges = false): void {
    const doc = this.state.doc;
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to).number;
    const start = Math.max(first, doc.lineAt(clipFrom).number);
    const end = Math.min(last, doc.lineAt(clipTo).number);
    for (let n = start; n <= end; n++) {
      let name = cls;
      if (edges && n === first) name += " " + cls + "--first";
      if (edges && n === last) name += " " + cls + "--last";
      this.out.push(lineClass(name).range(doc.line(n).from));
    }
  }

  /** Hides [from, to] plus the spaces right after it. */
  hideWithSpace(from: number, to: number): void {
    const line = this.state.doc.lineAt(to);
    let end = to;
    while (end < line.to && end - to < 4 && this.state.sliceDoc(end, end + 1) === " ") end++;
    this.hide(from, end);
  }

  widget(from: number, to: number, widget: import("@codemirror/view").WidgetType): void {
    if (from < to) this.out.push(Decoration.replace({ widget }).range(from, to));
  }

  attrLine(pos: number, cls: string, style: string): void {
    this.out.push(Decoration.line({ class: cls, attributes: { style } }).range(this.state.doc.lineAt(pos).from));
  }
}

function listMarker(b: Builder, node: SyntaxNode): void {
  const doc = b.state.doc;
  const item = node.parent;
  const list = item?.parent;
  if (!item || !list) return;
  const line = doc.lineAt(node.from);
  const task = item.getChild("Task");
  const taskMarker = task?.firstChild?.name === "TaskMarker" ? task.firstChild : null;
  const onLine = taskMarker && doc.lineAt(taskMarker.from).number === line.number ? taskMarker : null;
  if (b.lineActive(node.from)) {
    b.mark(node.from, node.to, "cm-md-list-mark");
    if (onLine) b.mark(onLine.from, onLine.to, "cm-md-list-mark");
    return;
  }
  const depth = listDepth(node);
  const markText = doc.sliceString(node.from, node.to);
  const ordered = list.name === "OrderedList";
  const own = ordered ? Math.max(LIST_INDENT, 0.62 * markText.length + 0.5) : LIST_INDENT;
  const width = Math.round((depth * LIST_INDENT + own) * 100) / 100;
  const end = onLine ? onLine.to : node.to;
  let stop = end;
  while (stop < line.to && stop - end < 4 && doc.sliceString(stop, stop + 1) === " ") stop++;
  if (onLine) {
    const checked = /\[[xX]\]/.test(doc.sliceString(onLine.from, onLine.to));
    b.widget(line.from, stop, new CheckboxWidget(checked, width, b.taskLabel));
    if (checked) b.mark(stop, line.to, "cm-md-task-done");
  } else {
    b.widget(line.from, stop, new ListMarkerWidget(ordered ? markText : "•", width));
  }
  b.attrLine(line.from, "cm-md-li", "--md-hang:" + width + "em");
}

function fencedCode(b: Builder, node: SyntaxNode, clipFrom: number, clipTo: number): void {
  const doc = b.state.doc;
  const info = node.getChild("CodeInfo");
  const language = info ? doc.sliceString(info.from, info.to).trim() : "";
  const touched = b.touchesLines(node.from, node.to);
  if (!touched && /^mermaid$/i.test(language)) return; // rendered by the block field
  b.lines(node.from, node.to, clipFrom, clipTo, "cm-md-codeblock", true);
  const marks = node.getChildren("CodeMark");
  if (touched) {
    for (const m of marks) b.mark(m.from, m.to, "cm-md-fence");
    if (info) b.mark(info.from, info.to, "cm-md-fence");
    return;
  }
  const open = marks[0];
  if (open && open.from >= clipFrom && open.from <= clipTo) {
    b.widget(open.from, doc.lineAt(open.from).to, new CodeLabelWidget(language));
  }
  const close = marks.length > 1 ? marks[marks.length - 1] : null;
  if (close && close.from >= clipFrom && close.from <= clipTo) b.hide(close.from, doc.lineAt(close.from).to);
}

function link(b: Builder, node: SyntaxNode): void {
  const doc = b.state.doc;
  const marks = node.getChildren("LinkMark");
  const url = node.getChild("URL");
  const label = node.getChild("LinkLabel");
  if (marks.length < 2 || (!url && !label)) return;
  const textFrom = marks[0].to;
  const textTo = marks[1].from;
  const href = url ? unwrap(doc.sliceString(url.from, url.to)) : "";
  if (b.touches(node.from, node.to)) {
    b.mark(textFrom, textTo, "cm-md-link-text");
    if (url) b.mark(url.from, url.to, "cm-md-url");
    return;
  }
  b.hide(node.from, textFrom);
  b.hide(textTo, node.to);
  if (textFrom < textTo) {
    b.out.push(Decoration.mark({ class: "cm-md-link", attributes: href ? { "data-href": href } : {} }).range(textFrom, textTo));
  }
}

function visit(b: Builder, node: SyntaxNode, clipFrom: number, clipTo: number): boolean {
  const name = node.name;
  const doc = b.state.doc;
  switch (name) {
    case "ATXHeading1": case "ATXHeading2": case "ATXHeading3":
    case "ATXHeading4": case "ATXHeading5": case "ATXHeading6": {
      b.line(node.from, "cm-md-h cm-md-h" + name.slice(-1));
      if (!b.lineActive(node.from)) {
        const marks = node.getChildren("HeaderMark");
        marks.forEach((m, i) => (i === 0 ? b.hideWithSpace(m.from, m.to) : b.hide(m.from, m.to)));
      }
      return true;
    }
    case "SetextHeading1": case "SetextHeading2": {
      const underline = node.getChild("HeaderMark");
      const level = name.slice(-1);
      const last = underline ? doc.lineAt(underline.from).number : doc.lineAt(node.to).number + 1;
      for (let n = doc.lineAt(node.from).number; n < last; n++) b.line(doc.line(n).from, "cm-md-h cm-md-h" + level);
      if (underline && !b.touchesLines(node.from, node.to)) b.line(underline.from, "cm-md-setext-mark");
      return true;
    }
    case "Emphasis": case "StrongEmphasis": case "Strikethrough": {
      b.mark(node.from, node.to, name === "Emphasis" ? "cm-md-em" : name === "StrongEmphasis" ? "cm-md-strong" : "cm-md-strike");
      const markName = name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark";
      const touched = b.touches(node.from, node.to);
      for (const m of node.getChildren(markName)) touched ? b.mark(m.from, m.to, "cm-md-mark") : b.hide(m.from, m.to);
      return true;
    }
    case "InlineCode": {
      b.mark(node.from, node.to, "cm-md-inline-code");
      const touched = b.touches(node.from, node.to);
      for (const m of node.getChildren("CodeMark")) touched ? b.mark(m.from, m.to, "cm-md-mark") : b.hide(m.from, m.to);
      return false;
    }
    case "Link":
      link(b, node);
      return true;
    case "Image": {
      if (b.touches(node.from, node.to)) {
        b.mark(node.from, node.to, "cm-md-image-src");
        return false;
      }
      // The image itself is the thumbnail under the line (block field); a line
      // holding nothing but images collapses so only the picture shows.
      b.hide(node.from, node.to);
      const line = doc.lineAt(node.from);
      if (!b.lineActive(node.from) && IMAGE_ONLY_LINE.test(line.text)) b.line(line.from, "cm-md-image-line");
      return false;
    }
    case "Autolink": {
      const url = node.getChild("URL");
      if (!url) return false;
      if (!b.touches(node.from, node.to)) for (const m of node.getChildren("LinkMark")) b.hide(m.from, m.to);
      b.out.push(Decoration.mark({ class: "cm-md-link", attributes: { "data-href": doc.sliceString(url.from, url.to) } }).range(url.from, url.to));
      return false;
    }
    case "URL": {
      const parent = node.parent?.name;
      if (parent === "Link" || parent === "Image" || parent === "Autolink" || parent === "LinkReference") return false;
      b.out.push(Decoration.mark({ class: "cm-md-link", attributes: { "data-href": doc.sliceString(node.from, node.to) } }).range(node.from, node.to));
      return false;
    }
    case "InlineMath": {
      if (b.touches(node.from, node.to)) {
        b.mark(node.from, node.to, "cm-md-math-src");
        return false;
      }
      const marks = node.getChildren("InlineMathMark");
      const inner = marks.length === 2 ? doc.sliceString(marks[0].to, marks[1].from) : doc.sliceString(node.from, node.to);
      b.widget(node.from, node.to, new MathWidget(inner, marks.length === 2 && marks[0].to - marks[0].from === 2));
      return false;
    }
    case "Escape":
      if (!b.touches(node.from, node.to)) b.hide(node.from, node.from + 1);
      return false;
    case "ListMark":
      listMarker(b, node);
      return false;
    case "TaskMarker":
      return false;
    case "Task": {
      return true;
    }
    case "Blockquote":
      b.lines(node.from, node.to, clipFrom, clipTo, "cm-md-quote");
      return true;
    case "QuoteMark":
      if (!b.lineActive(node.from)) b.hideWithSpace(node.from, node.to);
      else b.mark(node.from, node.to, "cm-md-mark");
      return false;
    case "HorizontalRule":
      b.line(node.from, "cm-md-hr-line");
      if (!b.lineActive(node.from)) b.widget(node.from, node.to, HR);
      return false;
    case "FencedCode":
      fencedCode(b, node, clipFrom, clipTo);
      return false;
    case "CodeBlock":
      b.lines(node.from, node.to, clipFrom, clipTo, "cm-md-codeblock", true);
      return false;
    case "Table":
      if (!b.touchesLines(node.from, node.to)) return false; // rendered by the block field
      b.lines(node.from, node.to, clipFrom, clipTo, "cm-md-table-src");
      return true;
    case "TableDelimiter":
      b.mark(node.from, node.to, "cm-md-pipe");
      return false;
    case "BlockMath": {
      if (!b.touchesLines(node.from, node.to)) return false;
      b.lines(node.from, node.to, clipFrom, clipTo, "cm-md-math-block-src");
      for (const m of node.getChildren("BlockMathMark")) b.mark(m.from, m.to, "cm-md-mark");
      return false;
    }
    case "HTMLBlock": case "CommentBlock": case "LinkReference": case "ProcessingInstructionBlock":
      return false;
    default:
      return true;
  }
}

export function buildInline(view: EditorView): DecorationSet {
  const builder = new Builder(view.state);
  const tree = syntaxTree(view.state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({ from, to, enter: (ref) => visit(builder, ref.node, from, to) });
  }
  return Decoration.set(builder.out, true);
}

export const liveInline = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInline(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.selectionSet ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        this.decorations = buildInline(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);
