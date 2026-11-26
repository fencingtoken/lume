import { EditorSelection, type ChangeSpec, type EditorState, type SelectionRange } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { command, placeholder, type MarkdownPlaceholders, type MdCommand } from "./context";
import { parseLine } from "./lines";

/** @lezer/common's SyntaxNode, without depending on that package directly. */
export type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

export type InlineKind = "bold" | "italic" | "strike" | "code";

interface InlineSpec {
  node: string;
  mark: string;
  markNode: string;
  ph: keyof MarkdownPlaceholders;
}

const INLINE: Record<InlineKind, InlineSpec> = {
  bold: { node: "StrongEmphasis", mark: "**", markNode: "EmphasisMark", ph: "bold" },
  italic: { node: "Emphasis", mark: "*", markNode: "EmphasisMark", ph: "italic" },
  strike: { node: "Strikethrough", mark: "~~", markNode: "StrikethroughMark", ph: "strike" },
  code: { node: "InlineCode", mark: "`", markNode: "CodeMark", ph: "code" },
};

/** The innermost node named `name` covering [from, to]; empty ranges must sit strictly inside. */
export function enclosingNode(state: EditorState, from: number, to: number, name: string): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const [pos, side] of [[from, 1], [to, -1]] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== name) continue;
      const inside = from === to ? node.from < from && from < node.to : node.from <= from && to <= node.to;
      if (inside) return node;
    }
  }
  return null;
}

/** Deletions that strip a node's opening and closing marks. */
function unwrapChanges(node: SyntaxNode, markNode: string): ChangeSpec[] {
  const first = node.firstChild;
  const last = node.lastChild;
  const out: ChangeSpec[] = [];
  if (first && first.name === markNode) out.push({ from: first.from, to: first.to });
  if (last && last !== first && last.name === markNode) out.push({ from: last.from, to: last.to });
  return out;
}

/** Per-line pieces of a range, skipping block prefixes and outer whitespace. */
export function segments(state: EditorState, range: SelectionRange): { from: number; to: number }[] {
  if (range.empty) return [{ from: range.from, to: range.to }];
  const out: { from: number; to: number }[] = [];
  const doc = state.doc;
  for (let n = doc.lineAt(range.from).number; n <= doc.lineAt(range.to).number; n++) {
    const line = doc.line(n);
    const content = line.from + parseLine(line.text).contentStart;
    let from = Math.max(range.from, line.from);
    let to = Math.min(range.to, line.to);
    if (from <= content) from = Math.max(from, content);
    const text = doc.sliceString(from, to);
    from += text.length - text.trimStart().length;
    to -= text.length - text.trimEnd().length;
    if (to > from) out.push({ from, to });
  }
  return out;
}

/** Plain-text fallback: markers right outside the range (no syntax tree available). */
function textEnclosed(state: EditorState, from: number, to: number, mark: string): boolean {
  if (from === to || from < mark.length) return false;
  const doc = state.doc;
  if (doc.sliceString(from - mark.length, from) !== mark || doc.sliceString(to, to + mark.length) !== mark) return false;
  if (mark.length > 1) return true;
  return doc.sliceString(from - 2, from - 1) !== mark && doc.sliceString(to + 1, to + 2) !== mark;
}

export function toggleInline(kind: InlineKind): MdCommand {
  const spec = INLINE[kind];
  return command((state) => {
    const changes: ChangeSpec[] = [];
    const anchors: { from: number; to: number; ph?: number }[] = [];
    const seen = new Set<number>();
    const pieces = state.selection.ranges.map((range) => ({ range, segs: segments(state, range) }));
    const all = pieces.flatMap((p) => p.segs);
    const enclosed = all.map((s) => enclosingNode(state, s.from, s.to, spec.node));
    const allOn = all.length > 0 && all.every((s, i) => enclosed[i] || textEnclosed(state, s.from, s.to, spec.mark));
    if (allOn) {
      all.forEach((s, i) => {
        const node = enclosed[i];
        if (node) {
          if (!seen.has(node.from)) changes.push(...unwrapChanges(node, spec.markNode));
          seen.add(node.from);
        } else {
          changes.push({ from: s.from - spec.mark.length, to: s.from }, { from: s.to, to: s.to + spec.mark.length });
        }
      });
      for (const { range } of pieces) anchors.push({ from: range.from, to: range.to });
    } else {
      for (const { range, segs } of pieces) {
        if (range.empty) {
          const text = placeholder(state, spec.ph);
          changes.push({ from: range.from, insert: spec.mark + text + spec.mark });
          anchors.push({ from: range.from, to: range.from, ph: text.length });
          continue;
        }
        for (const s of segs) {
          if (enclosingNode(state, s.from, s.to, spec.node)) continue;
          const text = state.doc.sliceString(s.from, s.to);
          // Same-kind spans inside the piece are absorbed by the new outer one.
          syntaxTree(state).iterate({
            from: s.from,
            to: s.to,
            enter: (node) => {
              if (node.name === spec.node && node.from >= s.from && node.to <= s.to) changes.push(...unwrapChanges(node.node, spec.markNode));
            },
          });
          const open = kind === "code" && text.includes("`") ? "`` " : spec.mark;
          const close = open === spec.mark ? spec.mark : " ``";
          changes.push({ from: s.from, insert: open }, { from: s.to, insert: close });
        }
        const first = segs[0];
        const last = segs[segs.length - 1];
        anchors.push({ from: first ? first.from : range.from, to: last ? last.to : range.to });
      }
    }
    if (changes.length === 0) return null;
    const set = state.changes(changes);
    const ranges = anchors.map((a) => {
      if (a.ph !== undefined) {
        const start = set.mapPos(a.from, -1) + spec.mark.length;
        return EditorSelection.range(start, start + a.ph);
      }
      return EditorSelection.range(set.mapPos(a.from, 1), set.mapPos(a.to, -1));
    });
    return { changes: set, selection: EditorSelection.create(ranges, state.selection.mainIndex) };
  });
}

export const toggleBold = toggleInline("bold");
export const toggleItalic = toggleInline("italic");
export const toggleStrike = toggleInline("strike");
export const toggleInlineCode = toggleInline("code");
