import { EditorSelection, type ChangeSpec, type EditorState, type Line } from "@codemirror/state";
import { command, placeholder, type MdCommand } from "./context";
import { headingPrefix, isBlank, listKind, listStart, parseLine, type ListKind } from "./lines";

/** Lines touched by the selection, once each, in document order. */
export function selectedLines(state: EditorState): Line[] {
  const seen = new Map<number, Line>();
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    let last = state.doc.lineAt(range.to).number;
    // A selection ending at a line start does not include that line.
    if (last > first && state.doc.line(last).from === range.to) last--;
    for (let n = first; n <= last; n++) if (!seen.has(n)) seen.set(n, state.doc.line(n));
  }
  return [...seen.values()].sort((a, b) => a.number - b.number);
}

/** Non-blank lines, or every line when all are blank (a single empty line). */
function workLines(state: EditorState): Line[] {
  const lines = selectedLines(state);
  const filled = lines.filter((l) => !isBlank(l.text));
  return filled.length ? filled : lines;
}

/** Map the selection so cursors at an insertion point land after it. */
function mappedSelection(state: EditorState, changes: ReturnType<EditorState["changes"]>) {
  return EditorSelection.create(
    state.selection.ranges.map((r) =>
      r.empty
        ? EditorSelection.cursor(changes.mapPos(r.head, 1))
        : EditorSelection.range(changes.mapPos(r.anchor, r.anchor < r.head ? 1 : -1), changes.mapPos(r.head, r.anchor < r.head ? -1 : 1)),
    ),
    state.selection.mainIndex,
  );
}

/** Level 1-6 makes the lines headings at that level; 0 turns them back into paragraphs. */
export function setHeading(level: number): MdCommand {
  return command((state) => {
    const lines = workLines(state);
    const changes: ChangeSpec[] = [];
    const want = level > 0 ? "#".repeat(Math.min(6, level)) + " " : "";
    if (lines.length === 1 && isBlank(lines[0].text) && want) {
      const line = lines[0];
      const text = placeholder(state, "heading");
      return {
        changes: { from: line.from, to: line.to, insert: want + text },
        selection: EditorSelection.range(line.from + want.length, line.from + want.length + text.length),
      };
    }
    for (const line of lines) {
      const start = parseLine(line.text).contentStart;
      const prefix = headingPrefix(line.text, start);
      if (prefix === want) continue;
      changes.push({ from: line.from + start, to: line.from + start + prefix.length, insert: want });
    }
    if (!changes.length) return null;
    const set = state.changes(changes);
    return { changes: set, selection: mappedSelection(state, set) };
  });
}

/** Number the next ordered item after the line above, when it continues a list at the same depth. */
function startNumber(state: EditorState, line: Line, prefix: string): number {
  if (line.number <= 1) return 1;
  const above = state.doc.line(line.number - 1).text;
  const parts = parseLine(above);
  if (listKind(parts) !== "ordered" || above.slice(0, listStart(parts)) !== prefix) return 1;
  return parseInt(parts.marker, 10) + 1;
}

/** Toggle bullet, ordered or task list markers on the selected lines. */
export function toggleList(kind: ListKind): MdCommand {
  return command((state) => {
    const lines = workLines(state);
    const parsed = lines.map((l) => parseLine(l.text));
    const allOn = parsed.every((p) => listKind(p) === kind);
    const changes: ChangeSpec[] = [];
    const counters = new Map<string, number>();
    lines.forEach((line, i) => {
      const parts = parsed[i];
      const from = line.from + listStart(parts);
      const to = line.from + parts.contentStart;
      if (allOn) {
        changes.push({ from, to });
        return;
      }
      const current = listKind(parts);
      if (current === kind) return;
      const prefix = line.text.slice(0, listStart(parts));
      let marker: string;
      if (kind === "ordered") {
        const n = counters.get(prefix) ?? startNumber(state, line, prefix);
        counters.set(prefix, n + 1);
        marker = n + ". ";
      } else {
        const bullet = current === "bullet" || current === "task" ? parts.marker.replace(/\d+[.)]/, "-") : "-";
        marker = bullet + " " + (kind === "task" ? "[ ] " : "");
      }
      changes.push({ from, to, insert: marker });
    });
    if (!changes.length) return null;
    const set = state.changes(changes);
    return { changes: set, selection: mappedSelection(state, set) };
  });
}

export const toggleBulletList = toggleList("bullet");
export const toggleOrderedList = toggleList("ordered");
export const toggleTaskList = toggleList("task");

/** Add a blockquote level to the selected lines, or remove one when every line is quoted. */
export const toggleQuote = command((state) => {
  const all = selectedLines(state);
  const lines = workLines(state);
  const allOn = lines.every((l) => parseLine(l.text).quote !== "");
  const changes: ChangeSpec[] = [];
  for (const line of allOn ? lines : all) {
    const parts = parseLine(line.text);
    const at = line.from + parts.indent.length;
    if (allOn) {
      const m = /^>[ \t]?/.exec(parts.quote)!;
      changes.push({ from: at, to: at + m[0].length });
    } else {
      changes.push({ from: at, insert: isBlank(line.text) && all.length > 1 ? ">" : "> " });
    }
  }
  if (!changes.length) return null;
  const set = state.changes(changes);
  return { changes: set, selection: mappedSelection(state, set) };
});
