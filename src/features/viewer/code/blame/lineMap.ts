import type { ChangeSet, Text } from "@codemirror/state";
import type { GitBlameHunk } from "@/types";

/**
 * Which blame hunk owns each line of the editor document, and which line of
 * the saved file it was. Built from the saved-file hunks and moved with the
 * editor's ChangeSets, so annotations follow edits without a new request.
 *
 * owner[i] / saved[i] describe line i + 1 of the current document.
 */
export interface LineMap {
  /** Hunk index, or UNSAVED / NONE. */
  owner: Int32Array;
  /** 1-based line in the saved file, 0 for unsaved lines. */
  saved: Int32Array;
}

/** A line the user changed since the last save. */
export const UNSAVED = -2;
/** No annotation (outside a partial answer, past the blamed text). */
export const NONE = -3;

/** Map of the saved file itself: line n belongs to the hunk covering n. */
export function buildLineMap(hunks: GitBlameHunk[], lines: number): LineMap {
  const owner = new Int32Array(lines).fill(NONE);
  const saved = new Int32Array(lines);
  for (let index = 0; index < lines; index += 1) saved[index] = index + 1;
  hunks.forEach((hunk, hunkIndex) => {
    const from = Math.max(1, hunk.startLine);
    const to = Math.min(lines, hunk.endLine);
    for (let line = from; line <= to; line += 1) owner[line - 1] = hunkIndex;
  });
  return { owner, saved };
}

/**
 * Moves a map through an edit. Untouched lines keep their owner; lines an edit
 * touched become UNSAVED. Typing Enter at the end or start of a line, and
 * deleting whole lines, keep the surviving line's owner, as an annotate view
 * in an IDE does.
 */
export function mapLineMap(map: LineMap, changes: ChangeSet, oldDoc: Text, newDoc: Text): LineMap {
  if (changes.empty) return map;
  const owner = new Int32Array(newDoc.lines).fill(UNSAVED);
  const saved = new Int32Array(newDoc.lines);
  const oldLines = Math.min(oldDoc.lines, map.owner.length);
  // Next old / new line (1-based) not written yet.
  let oldNext = 1;
  let newNext = 1;
  const copyRun = (oldUntil: number, newUntil: number) => {
    const count = Math.min(oldUntil - oldNext, newUntil - newNext);
    if (count > 0) {
      owner.set(map.owner.subarray(oldNext - 1, oldNext - 1 + count), newNext - 1);
      saved.set(map.saved.subarray(oldNext - 1, oldNext - 1 + count), newNext - 1);
    }
    oldNext = oldUntil;
    newNext = newUntil;
  };
  const keep = (oldLine: number, newLine: number) => {
    if (oldLine < 1 || oldLine > oldLines || newLine < 1 || newLine > newDoc.lines) return;
    owner[newLine - 1] = map.owner[oldLine - 1];
    saved[newLine - 1] = map.saved[oldLine - 1];
  };
  changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    const oldStart = oldDoc.lineAt(fromA);
    const oldEnd = oldDoc.lineAt(toA);
    const newStart = newDoc.lineAt(fromB).number;
    const newEnd = newDoc.lineAt(toB).number;
    const fresh = oldStart.number >= oldNext;
    if (fresh) copyRun(oldStart.number, newStart);
    // Every new line of this change is unsaved unless a rule below keeps it.
    const firstNew = Math.max(newNext, newStart);
    for (let line = firstNew; line <= newEnd; line += 1) owner[line - 1] = UNSAVED;
    if (fresh) {
      const text = inserted.length > 0 ? inserted.sliceString(0) : "";
      const startsWithBreak = text.startsWith("\n");
      const endsWithBreak = text.endsWith("\n");
      if (fromA === oldStart.to && toA === oldEnd.to && (text.length === 0 ? toA > fromA : startsWithBreak)) {
        // Break or deletion after the end of the first line: that line stays.
        keep(oldStart.number, newStart);
      } else if (fromA === oldStart.from && toA === oldEnd.from && (text.length === 0 ? toA > fromA : endsWithBreak)) {
        // Lines inserted or removed before the start of the last line: it stays.
        keep(oldEnd.number, newEnd);
      }
    }
    oldNext = Math.max(oldNext, oldEnd.number + 1);
    newNext = Math.max(newNext, newEnd + 1);
  });
  copyRun(oldDoc.lines + 1, newDoc.lines + 1);
  return { owner, saved };
}
