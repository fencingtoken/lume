import { WidgetType, type EditorView } from "@codemirror/view";

/**
 * Inline widgets of the live-preview editor. Every widget compares by content
 * (eq), so a rebuilt decoration set reuses the existing DOM.
 */

/** Bullet / number gutter for an unrevealed list item (hanging indent). */
export class ListMarkerWidget extends WidgetType {
  constructor(readonly text: string, readonly width: number) {
    super();
  }
  eq(other: ListMarkerWidget): boolean {
    return other.text === this.text && other.width === this.width;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.text === "•" ? "cm-md-marker cm-md-bullet" : "cm-md-marker cm-md-number";
    span.style.width = this.width + "em";
    span.setAttribute("aria-hidden", "true");
    const glyph = document.createElement("span");
    glyph.className = "cm-md-marker__glyph";
    glyph.textContent = this.text;
    span.append(glyph);
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

/** Toggles "[ ]" / "[x]" of the task item whose line starts at the widget. */
export function toggleTaskAt(view: EditorView, pos: number): boolean {
  if (view.state.readOnly) return false;
  const line = view.state.doc.lineAt(pos);
  const match = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])\]/.exec(line.text);
  if (!match) return false;
  const at = line.from + match[1].length;
  view.dispatch({
    changes: { from: at, to: at + 1, insert: match[2] === " " ? "x" : " " },
    userEvent: "input.toggle",
  });
  return true;
}

/** Task checkbox: a focusable button with role="checkbox" that edits the source. */
export class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly width: number, readonly label: string) {
    super();
  }
  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked && other.width === this.width && other.label === this.label;
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-md-marker cm-md-task";
    wrap.style.width = this.width + "em";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-md-checkbox";
    button.setAttribute("role", "checkbox");
    button.setAttribute("aria-checked", String(this.checked));
    button.setAttribute("aria-label", this.label);
    if (view.state.readOnly) button.setAttribute("aria-disabled", "true");
    const toggle = () => {
      const pos = view.posAtDOM(wrap);
      if (toggleTaskAt(view, pos)) view.focus();
    };
    // mousedown would move the cursor onto the line and reveal the markup.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      toggle();
    });
    button.addEventListener("keydown", (event) => {
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        toggle();
      }
    });
    wrap.append(button);
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

export class HrWidget extends WidgetType {
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-hr";
    span.setAttribute("role", "separator");
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

/** Language label shown in place of an unrevealed opening fence. */
export class CodeLabelWidget extends WidgetType {
  constructor(readonly language: string) {
    super();
  }
  eq(other: CodeLabelWidget): boolean {
    return other.language === this.language;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-code-label";
    span.textContent = this.language;
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

// KaTeX ------------------------------------------------------------------------

interface KatexModule {
  renderToString: (source: string, options: Record<string, unknown>) => string;
}

let katexLoader: Promise<KatexModule> | null = null;
const mathCache = new Map<string, string>();
const MATH_CACHE_LIMIT = 400;

function loadKatex(): Promise<KatexModule> {
  katexLoader ??= import("katex").then((mod) => ((mod as { default?: KatexModule }).default ?? mod) as KatexModule);
  return katexLoader;
}

function renderMath(katex: KatexModule, source: string, display: boolean): string {
  const key = (display ? "D" : "I") + source;
  const cached = mathCache.get(key);
  if (cached !== undefined) return cached;
  let html: string;
  try {
    html = katex.renderToString(source, { displayMode: display, throwOnError: false, strict: "ignore", output: "htmlAndMathml" });
  } catch {
    html = "";
  }
  if (mathCache.size >= MATH_CACHE_LIMIT) mathCache.delete(mathCache.keys().next().value as string);
  mathCache.set(key, html);
  return html;
}

/** KaTeX for "$...$" (inline) or a "$$" block, loaded on first use. */
export class MathWidget extends WidgetType {
  constructor(readonly source: string, readonly display: boolean) {
    super();
  }
  eq(other: MathWidget): boolean {
    return other.source === this.source && other.display === this.display;
  }
  get estimatedHeight(): number {
    return this.display ? 56 : -1;
  }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display ? "cm-md-math cm-md-math--block" : "cm-md-math";
    const fill = (katex: KatexModule) => {
      const html = renderMath(katex, this.source, this.display);
      if (html) el.innerHTML = html;
      else el.textContent = this.source;
      if (this.display) view.requestMeasure();
    };
    const key = (this.display ? "D" : "I") + this.source;
    if (mathCache.has(key) && katexLoader) {
      el.innerHTML = mathCache.get(key) ?? "";
    } else {
      el.textContent = this.source;
      el.classList.add("is-pending");
      void loadKatex()
        .then((katex) => {
          el.classList.remove("is-pending");
          fill(katex);
        })
        .catch(() => el.classList.remove("is-pending"));
    }
    return el;
  }
  ignoreEvent(): boolean {
    return false;
  }
}
