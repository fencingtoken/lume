import { EditorSelection, type ChangeSpec, type EditorState } from "@codemirror/state";
import { command, placeholder } from "./context";
import { enclosingNode } from "./inline";

const URL_LIKE = /^(?:https?:\/\/|mailto:|ftp:\/\/)[^\s<>]+$/i;

export function isUrl(text: string): boolean {
  return URL_LIKE.test(text.trim());
}

/** Link destination, in angle brackets when it has spaces or parentheses that would end it. */
export function linkDestination(url: string): string {
  return /[\s()<>]/.test(url) ? "<" + url.replace(/[<>]/g, encodeURIComponent) + ">" : url;
}

/** Escape the characters that would close a link label early. */
function labelText(text: string): string {
  return text.replace(/([\[\]])/g, "\\$1");
}

/** The label text of a Link node: between "[" and "]". */
function linkLabel(state: EditorState, from: number, to: number): string | null {
  const text = state.doc.sliceString(from, to);
  const close = text.indexOf("](");
  if (!text.startsWith("[") || close < 0) return null;
  return text.slice(1, close);
}

/**
 * Cmd+K. Inside a link: unwrap it back to its text. With a selection: make it
 * the link text (or the URL, when the selection is one) and select the other
 * part. Without one: insert a placeholder link and select its text.
 */
export const toggleLink = command((state) => {
  const changes: ChangeSpec[] = [];
  const marks: { at: number; offset: number; length: number }[] = [];
  const unwrap = state.selection.ranges.map((r) => enclosingNode(state, r.from, r.to, "Link"));
  if (unwrap.every(Boolean)) {
    const done = new Set<number>();
    for (const node of unwrap) {
      if (!node || done.has(node.from)) continue;
      done.add(node.from);
      const label = linkLabel(state, node.from, node.to);
      // Two deletions, so a cursor inside the text stays where it was.
      if (label !== null) changes.push({ from: node.from, to: node.from + 1 }, { from: node.from + 1 + label.length, to: node.to });
    }
    return changes.length ? { changes } : null;
  }
  for (const range of state.selection.ranges) {
    const text = state.doc.sliceString(range.from, range.to);
    let insert: string;
    let offset: number;
    let length: number;
    if (text && isUrl(text)) {
      const label = placeholder(state, "linkText");
      insert = "[" + label + "](" + linkDestination(text.trim()) + ")";
      offset = 1;
      length = label.length;
    } else if (text) {
      const url = placeholder(state, "linkUrl");
      const label = labelText(text);
      insert = "[" + label + "](" + url + ")";
      offset = label.length + 3;
      length = url.length;
    } else {
      const label = placeholder(state, "linkText");
      insert = "[" + label + "](" + placeholder(state, "linkUrl") + ")";
      offset = 1;
      length = label.length;
    }
    changes.push({ from: range.from, to: range.to, insert });
    marks.push({ at: range.from, offset, length });
  }
  const set = state.changes(changes);
  const ranges = marks.map((m) => {
    const start = set.mapPos(m.at, -1) + m.offset;
    return EditorSelection.range(start, start + m.length);
  });
  return { changes: set, selection: EditorSelection.create(ranges, state.selection.mainIndex) };
});

/** Spec that turns the current selection into a link to url (paste-over-selection). */
export function linkSelectionTo(state: EditorState, url: string) {
  const range = state.selection.main;
  if (range.empty || !isUrl(url)) return null;
  const text = state.doc.sliceString(range.from, range.to);
  if (text.includes("\n") || isUrl(text)) return null;
  const insert = "[" + labelText(text) + "](" + linkDestination(url.trim()) + ")";
  return {
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(range.from + insert.length),
  };
}
