import type { Extension } from "@codemirror/state";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";

// @lezer/markdown is only a transitive dependency, so its context types are
// described structurally here (the subset these parsers use).
interface Element {
  readonly type: number;
}
interface InlineContext {
  readonly end: number;
  char(pos: number): number;
  elt(type: string, from: number, to: number, children?: readonly Element[]): Element;
  addElement(element: Element): number;
}
interface Line {
  readonly text: string;
  readonly pos: number;
  readonly next: number;
  readonly indent: number;
}
interface BlockContext {
  readonly lineStart: number;
  nextLine(): boolean;
  elt(type: string, from: number, to: number, children?: readonly Element[]): Element;
  addElement(element: Element): void;
}
type MarkdownExtension = NonNullable<NonNullable<Parameters<typeof markdown>[0]>["extensions"]>;

/**
 * The Markdown language for the editor: GFM (tables, task lists,
 * strikethrough, autolinks) plus "$" / "$$" math, with fenced code highlighted
 * through @codemirror/language-data. Keymaps are added by the editing
 * extensions, not by the language (addKeymap: false).
 */

const DOLLAR = 36;
const BACKSLASH = 92;
const SPACE = 32;
const TAB = 9;

function isBlank(ch: number): boolean {
  return ch === SPACE || ch === TAB || ch === 10 || ch === -1;
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function parseInlineMath(cx: InlineContext, next: number, pos: number): number {
  if (next !== DOLLAR) return -1;
  const double = cx.char(pos + 1) === DOLLAR;
  const open = double ? 2 : 1;
  const contentStart = pos + open;
  if (!double && isBlank(cx.char(contentStart))) return -1;
  for (let i = contentStart; i < cx.end; i++) {
    const ch = cx.char(i);
    if (ch === BACKSLASH) {
      i++;
      continue;
    }
    if (ch !== DOLLAR) continue;
    if (double) {
      if (cx.char(i + 1) !== DOLLAR || i === contentStart) continue;
      return cx.addElement(
        cx.elt("InlineMath", pos, i + 2, [cx.elt("InlineMathMark", pos, pos + 2), cx.elt("InlineMathMark", i, i + 2)]),
      );
    }
    const before = cx.char(i - 1);
    const after = cx.char(i + 1);
    if (i === contentStart || isBlank(before) || isDigit(after) || before === DOLLAR || after === DOLLAR) continue;
    return cx.addElement(
      cx.elt("InlineMath", pos, i + 1, [cx.elt("InlineMathMark", pos, pos + 1), cx.elt("InlineMathMark", i, i + 1)]),
    );
  }
  return -1;
}

function opensBlockMath(line: Line): boolean {
  return line.next === DOLLAR && line.text.charCodeAt(line.pos + 1) === DOLLAR && line.indent < 4;
}

function parseBlockMath(cx: BlockContext, line: Line): boolean {
  if (!opensBlockMath(line)) return false;
  const start = cx.lineStart + line.pos;
  const marks = [cx.elt("BlockMathMark", start, start + 2)];
  const rest = line.text.slice(line.pos + 2).trimEnd();
  let end = cx.lineStart + line.text.length;
  if (rest.length >= 2 && rest.endsWith("$$")) {
    const close = cx.lineStart + line.pos + 2 + rest.length;
    marks.push(cx.elt("BlockMathMark", close - 2, close));
    end = close;
    cx.nextLine();
  } else {
    while (cx.nextLine()) {
      const text = line.text.trimEnd();
      end = cx.lineStart + line.text.length;
      if (text.endsWith("$$")) {
        const close = cx.lineStart + text.length;
        marks.push(cx.elt("BlockMathMark", close - 2, close));
        end = close;
        cx.nextLine();
        break;
      }
    }
  }
  cx.addElement(cx.elt("BlockMath", start, end, marks));
  return true;
}

const mathConfig = {
  defineNodes: [
    { name: "InlineMath", style: tags.special(tags.string) },
    { name: "InlineMathMark", style: tags.processingInstruction },
    { name: "BlockMath", block: true, style: tags.special(tags.string) },
    { name: "BlockMathMark", style: tags.processingInstruction },
  ],
  parseInline: [{ name: "InlineMath", parse: parseInlineMath }],
  parseBlock: [
    {
      name: "BlockMath",
      parse: parseBlockMath,
      endLeaf: (_cx: BlockContext, line: Line) => opensBlockMath(line),
      before: "FencedCode",
    },
  ],
};

export const mathMarkdown = mathConfig as unknown as MarkdownExtension;

let support: Extension | null = null;

/** One shared instance: safe to call on every render. */
export function markdownSyntax(): Extension {
  support ??= markdown({
    base: markdownLanguage,
    codeLanguages: languages,
    addKeymap: false,
    extensions: [mathMarkdown],
  });
  return support;
}
