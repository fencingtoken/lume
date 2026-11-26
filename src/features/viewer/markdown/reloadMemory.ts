import { Text, type StateEffect } from "@codemirror/state";
import { reloadDiff, type LineHunk } from "@/features/viewer/code/changeDiff";

/**
 * What a Markdown viewer showed before an external reload remounted it (the
 * viewer is keyed by tab id + reloadToken): the text, the mode, and where the
 * reader was in the preview and in the editor. The next instance diffs the new
 * text against it, keeps the reader's place and marks what changed.
 */
export type MarkdownMode = "rendered" | "split" | "edit";

interface MarkdownBase {
  text: string;
  token: number;
  mode: MarkdownMode;
  /** CodeMirror scroll snapshot of the edit view, when it was open. */
  editScroll: StateEffect<unknown> | null;
  /** Source line of the preview block at the top of the view, and its offset. */
  previewLine: number | null;
  previewOffset: number;
}

export interface MarkdownReloadPlan {
  /** Changed lines in the new text; null when nothing should be marked. */
  hunks: LineHunk[] | null;
  editScroll: StateEffect<unknown> | null;
  previewLine: number | null;
  previewOffset: number;
}

const bases = new Map<string, MarkdownBase>();
const CAP = 24;

export const toText = (value: string): Text => Text.of(value.split(/\r\n?|\n/));

export function rememberMarkdown(tabId: string, base: MarkdownBase): void {
  bases.delete(tabId);
  bases.set(tabId, base);
  if (bases.size > CAP) {
    const oldest = bases.keys().next().value;
    if (oldest !== undefined) bases.delete(oldest);
  }
}

/** The mode to come back to when this mount is a reload of a remembered view. */
export function reloadedMode(tabId: string, token: number): MarkdownMode | null {
  const base = bases.get(tabId);
  return base && base.token < token ? base.mode : null;
}

/** Plan for a mount at `token`; ownWrite keeps the place but marks nothing. */
export function takeMarkdownPlan(tabId: string, token: number, text: string, ownWrite: boolean): MarkdownReloadPlan | null {
  const base = bases.get(tabId);
  if (!base || base.token >= token) return null;
  bases.delete(tabId);
  const oldDoc = toText(base.text);
  const newDoc = toText(text);
  const diff = reloadDiff(oldDoc, newDoc);
  if (!diff) return { hunks: null, editScroll: base.editScroll, previewLine: base.previewLine, previewOffset: base.previewOffset };
  let previewLine: number | null = null;
  if (base.previewLine !== null && diff.changes) {
    const line = Math.min(Math.max(1, base.previewLine), oldDoc.lines);
    previewLine = newDoc.lineAt(diff.changes.mapPos(oldDoc.line(line).from, 1)).number;
  }
  return {
    hunks: ownWrite ? null : diff.hunks,
    editScroll: base.editScroll && diff.changes ? base.editScroll.map(diff.changes) ?? null : null,
    previewLine,
    previewOffset: base.previewOffset,
  };
}
