/**
 * Line-level Markdown parsing shared by the block commands: container
 * prefixes (indent, blockquote markers), list markers and task boxes.
 * Pure string functions, no CodeMirror state.
 */

export type ListKind = "bullet" | "ordered" | "task";

export interface LineParts {
  /** Whitespace before any blockquote marker. */
  indent: string;
  /** Blockquote markers, e.g. "> > ". */
  quote: string;
  /** Whitespace between the quote and the list marker (nested list indent). */
  listIndent: string;
  /** "-", "*", "+", "1." or "1)"; empty when the line is not a list item. */
  marker: string;
  /** Whitespace after the marker. */
  markerSpace: string;
  /** "[ ] " or "[x] " including its trailing space; empty when not a task. */
  task: string;
  /** Offset of the content after all prefixes. */
  contentStart: number;
}

const HR = /^[ \t]*(?:>[ \t]?)*[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const PREFIX =
  /^([ \t]*)((?:>[ \t]?)*)([ \t]*)(?:([-*+]|\d{1,9}[.)])([ \t]+|$)(\[[ xX]\](?:[ \t]+|$))?)?/;

export function isHorizontalRule(text: string): boolean {
  return HR.test(text);
}

export function parseLine(text: string): LineParts {
  const m = PREFIX.exec(text)!;
  let marker = m[4] ?? "";
  let markerSpace = m[5] ?? "";
  let task = m[6] ?? "";
  if (marker && isHorizontalRule(text)) {
    marker = "";
    markerSpace = "";
    task = "";
  }
  const indent = m[1];
  const quote = m[2];
  const listIndent = m[3];
  const contentStart = indent.length + quote.length + listIndent.length + marker.length + markerSpace.length + task.length;
  return { indent, quote, listIndent, marker, markerSpace, task, contentStart };
}

export function listKind(parts: LineParts): ListKind | null {
  if (!parts.marker) return null;
  if (parts.task) return "task";
  return /\d/.test(parts.marker) ? "ordered" : "bullet";
}

/** Offset where list markup starts (after indent and quote prefix). */
export function listStart(parts: LineParts): number {
  return parts.indent.length + parts.quote.length + parts.listIndent.length;
}

/** Width of a list item's marker plus its spacing (the child indent). */
export function markerWidth(parts: LineParts): number {
  return parts.marker.length + Math.max(1, parts.markerSpace.length);
}

export function isBlank(text: string): boolean {
  return text.trim() === "";
}

/** A heading prefix ("## ") after the container prefix, or "". */
export function headingPrefix(text: string, from: number): string {
  const m = /^#{1,6}(?:[ \t]+|$)/.exec(text.slice(from));
  return m ? m[0] : "";
}

export function headingLevel(text: string): number {
  const parts = parseLine(text);
  const prefix = headingPrefix(text, parts.contentStart);
  return prefix ? prefix.trimEnd().length : 0;
}
