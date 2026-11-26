import type { ChangeSpec, EditorState, Line } from "@codemirror/state";
import { command } from "./context";
import { listKind, listStart, markerWidth, parseLine, type LineParts } from "./lines";
import { selectedLines } from "./blocks";

function listLines(state: EditorState): { line: Line; parts: LineParts }[] | null {
  const lines = selectedLines(state).map((line) => ({ line, parts: parseLine(line.text) }));
  return lines.length && lines.every((l) => listKind(l.parts)) ? lines : null;
}

/** Nearest list item above with a nested-list indent of at most `maxIndent` columns. */
function itemAbove(state: EditorState, line: Line, test: (indent: number) => boolean): LineParts | null {
  for (let n = line.number - 1; n >= 1; n--) {
    const text = state.doc.line(n).text;
    if (!text.trim()) continue;
    const parts = parseLine(text);
    if (!listKind(parts)) {
      // Lazy continuation / paragraph text inside an item: keep looking.
      if (/^[ \t]/.test(text)) continue;
      return null;
    }
    if (test(parts.listIndent.length + parts.indent.length)) return parts;
  }
  return null;
}

/**
 * Tab on list items: nest each selected item under the item above, by that
 * item's marker width. Returns false unless every selected line is a list item.
 */
export const indentListItem = command((state) => {
  const lines = listLines(state);
  if (!lines) return null;
  const changes: ChangeSpec[] = [];
  for (const { line, parts } of lines) {
    const own = parts.indent.length + parts.listIndent.length;
    const sibling = itemAbove(state, line, (indent) => indent <= own);
    const width = sibling && sibling.indent.length + sibling.listIndent.length === own ? markerWidth(sibling) : markerWidth(parts);
    const at = line.from + listStart(parts);
    changes.push({ from: at, insert: " ".repeat(width) });
    // A nested ordered list starts over at 1.
    if (listKind(parts) === "ordered" || (parts.task && /\d/.test(parts.marker))) {
      const num = parts.marker.match(/^\d+/)![0];
      changes.push({ from: at, to: at + num.length, insert: "1" });
    }
  }
  return { changes };
});

/** Shift-Tab on list items: move each to its parent item's indent. */
export const outdentListItem = command((state) => {
  const lines = listLines(state);
  if (!lines) return null;
  const changes: ChangeSpec[] = [];
  for (const { line, parts } of lines) {
    const own = parts.indent.length + parts.listIndent.length;
    if (own === 0) continue;
    const parent = itemAbove(state, line, (indent) => indent < own);
    const target = parent ? parent.indent.length + parent.listIndent.length : 0;
    const remove = Math.min(own - target, parts.listIndent.length || parts.indent.length);
    const start = parts.listIndent.length ? line.from + parts.indent.length + parts.quote.length : line.from;
    changes.push({ from: start, to: start + remove });
  }
  return changes.length ? { changes } : null;
});
