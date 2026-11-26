import { EditorSelection, type EditorState, type SelectionRange, type TransactionSpec } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { command, placeholder, type MdCommand } from "./context";
import { isBlank } from "./lines";
import type { SyntaxNode } from "./inline";

/**
 * Insert a block on its own lines at the main cursor: in place of a blank
 * line, else after the current line, always with blank lines around it so it
 * cannot merge into a paragraph (a "---" under text would make a heading).
 * select is [from, to] relative to the start of text.
 */
export function insertBlock(state: EditorState, text: string, select: [number, number]): TransactionSpec {
  const doc = state.doc;
  const line = doc.lineAt(state.selection.main.head);
  const blank = isBlank(line.text);
  const from = blank ? line.from : line.to;
  const prev = blank ? (line.number > 1 ? doc.line(line.number - 1) : null) : line;
  const next = line.number < doc.lines ? doc.line(line.number + 1) : null;
  const before = !prev ? "" : blank ? (isBlank(prev.text) ? "" : "\n") : "\n\n";
  const after = !next ? "\n" : isBlank(next.text) ? "" : "\n";
  const start = from + before.length;
  return {
    changes: { from, to: blank ? line.to : line.to, insert: before + text + after },
    selection: EditorSelection.range(start + select[0], start + select[1]),
  };
}

/** Lines fully covering the main selection, for wrapping in fences. */
function selectedBlock(state: EditorState): { from: number; to: number; text: string } | null {
  const range = state.selection.main;
  if (range.empty) return null;
  const first = state.doc.lineAt(range.from);
  let last = state.doc.lineAt(range.to);
  if (last.number > first.number && last.from === range.to) last = state.doc.line(last.number - 1);
  return { from: first.from, to: last.to, text: state.doc.sliceString(first.from, last.to) };
}

function fenceFor(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return fence;
}

export const insertHorizontalRule = command((state) => {
  const spec = insertBlock(state, "---", [0, 0]);
  const sel = (spec.selection as SelectionRange).head;
  return { ...spec, selection: EditorSelection.cursor(sel + 4) };
});

function fencedCodeAt(state: EditorState, pos: number): SyntaxNode | null {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); node; node = node.parent) {
    if (node.name === "FencedCode") return node;
  }
  return null;
}

/** The language of the fenced block at the cursor, or null outside one. */
export function codeBlockLanguage(state: EditorState): string | null {
  const node = fencedCodeAt(state, state.selection.main.head);
  if (!node) return null;
  const info = node.getChild("CodeInfo");
  return info ? state.doc.sliceString(info.from, info.to) : "";
}

/**
 * Fenced code block: inside one, set its language; with a selection, fence
 * the selected lines; otherwise insert an empty block with the cursor inside.
 */
export function insertCodeBlock(language = ""): MdCommand {
  const lang = language.trim().split(/\s/)[0] ?? "";
  return command((state) => {
    const fenced = fencedCodeAt(state, state.selection.main.head);
    if (fenced) {
      const info = fenced.getChild("CodeInfo");
      const mark = fenced.getChild("CodeMark");
      if (info) return { changes: { from: info.from, to: info.to, insert: lang } };
      if (mark) return { changes: { from: mark.to, insert: lang } };
      return null;
    }
    const block = selectedBlock(state);
    if (block) {
      const fence = fenceFor(block.text);
      const open = fence + lang + "\n";
      return {
        changes: { from: block.from, to: block.to, insert: open + block.text + "\n" + fence },
        selection: EditorSelection.range(block.from + open.length, block.from + open.length + block.text.length),
      };
    }
    const open = "```" + lang + "\n";
    return insertBlock(state, open + "\n```", [open.length, open.length]);
  });
}

/** A GFM table with rows lines (header included) and cols columns, pipes aligned. */
export function tableText(rows: number, cols: number, column = "Column"): { text: string; first: [number, number] } {
  const r = Math.max(1, Math.min(32, Math.floor(rows)));
  const c = Math.max(1, Math.min(32, Math.floor(cols)));
  const names = Array.from({ length: c }, (_, i) => column + " " + (i + 1));
  const widths = names.map((n) => Math.max(3, n.length));
  const row = (cells: string[]) => "| " + cells.map((cell, i) => cell.padEnd(widths[i])).join(" | ") + " |";
  const lines = [row(names), row(widths.map((w) => "-".repeat(w)))];
  for (let i = 1; i < r; i++) lines.push(row(widths.map(() => "")));
  return { text: lines.join("\n"), first: [2, 2 + names[0].length] };
}

/** Insert a table; the first header cell is selected. */
export function insertTable(rows: number, cols: number): MdCommand {
  return command((state) => {
    const { text, first } = tableText(rows, cols, placeholder(state, "tableColumn"));
    return insertBlock(state, text, first);
  });
}

export const MERMAID_TEMPLATE = "flowchart TD\n  A[Start] --> B{Choice}\n  B -->|Yes| C[Done]\n  B -->|No| A";

/** Insert a Mermaid block with a starter diagram, selected. */
export const insertMermaid = command((state) => {
  const open = "```mermaid\n";
  return insertBlock(state, open + MERMAID_TEMPLATE + "\n```", [open.length, open.length + MERMAID_TEMPLATE.length]);
});

/** Inline ($...$) or display ($$...$$) math around the selection or a selected placeholder. */
export function insertMath(display = false): MdCommand {
  return command((state) => {
    const range = state.selection.main;
    const text = state.doc.sliceString(range.from, range.to);
    if (!display && !text.includes("\n")) {
      const body = text || placeholder(state, "math");
      return {
        changes: { from: range.from, to: range.to, insert: "$" + body + "$" },
        selection: EditorSelection.range(range.from + 1, range.from + 1 + body.length),
      };
    }
    const block = selectedBlock(state);
    if (block) {
      return {
        changes: { from: block.from, to: block.to, insert: "$$\n" + block.text + "\n$$" },
        selection: EditorSelection.range(block.from + 3, block.from + 3 + block.text.length),
      };
    }
    const body = placeholder(state, "mathBlock");
    return insertBlock(state, "$$\n" + body + "\n$$", [3, 3 + body.length]);
  });
}
