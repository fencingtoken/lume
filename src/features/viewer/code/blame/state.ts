import { StateEffect, StateField, type Text } from "@codemirror/state";
import type { GitBlameCommit, GitBlameHunk, Language } from "@/types";
import { ageTiers, blameWidthCh, dateColumnCh, formatBlameDate } from "./model";
import { NONE, UNSAVED, mapLineMap, type LineMap } from "./lineMap";

/** Strings the gutter and the card show; read when data arrives. */
export interface BlameLabels {
  uncommitted: string;
  unsaved: string;
  openCommit: string;
  showBefore: string;
  uncommittedCard: string;
  unsavedCard: string;
  loading: string;
  gutterLabel: string;
}

/** One commit as the gutter shows it. */
export interface BlameSlot {
  commit: GitBlameCommit;
  /** Author time in ms. */
  timeMs: number;
  tier: number;
  date: string;
  author: string;
}

export interface BlameData {
  hunks: GitBlameHunk[];
  /** Slot of each hunk: an index into slots, or UNCOMMITTED. */
  hunkSlot: Int32Array;
  slots: BlameSlot[];
  partial: boolean;
  relPath: string;
  rev: string | null;
}

export interface BlameValue {
  /** The global switch, as last told by the loader. */
  enabled: boolean;
  /** A request is in flight (placeholder for lines without data). */
  loading: boolean;
  data: BlameData | null;
  map: LineMap | null;
  widthCh: number;
  labels: BlameLabels;
}

/** Display key of a line that is not committed yet. */
export const KEY_UNCOMMITTED = -1;
export const KEY_UNSAVED = UNSAVED;
export const KEY_NONE = NONE;

export const setBlameEnabled = StateEffect.define<boolean>();
export const setBlameLoading = StateEffect.define<boolean>();
export const setBlameData = StateEffect.define<{ data: BlameData | null; map: LineMap | null; widthCh?: number }>();
export const setBlameLabels = StateEffect.define<BlameLabels>();

export const DEFAULT_WIDTH_CH = 20;

export function emptyLabels(): BlameLabels {
  return {
    uncommitted: "Uncommitted",
    unsaved: "Unsaved",
    openCommit: "Open Commit",
    showBefore: "Show Version Before",
    uncommittedCard: "Not committed yet",
    unsavedCard: "Unsaved change",
    loading: "Loading annotations…",
    gutterLabel: "Git blame",
  };
}

export const blameField = StateField.define<BlameValue>({
  create: () => ({
    enabled: false,
    loading: false,
    data: null,
    map: null,
    widthCh: DEFAULT_WIDTH_CH,
    labels: emptyLabels(),
  }),
  update(value, transaction) {
    let next = value;
    if (transaction.docChanged && next.map) {
      next = {
        ...next,
        map: mapLineMap(next.map, transaction.changes, transaction.startState.doc, transaction.newDoc),
      };
    }
    for (const effect of transaction.effects) {
      if (effect.is(setBlameEnabled)) next = { ...next, enabled: effect.value };
      else if (effect.is(setBlameLoading)) next = { ...next, loading: effect.value };
      else if (effect.is(setBlameLabels)) next = { ...next, labels: effect.value };
      else if (effect.is(setBlameData)) {
        next = {
          ...next,
          data: effect.value.data,
          map: effect.value.map,
          widthCh: effect.value.widthCh ?? next.widthCh,
        };
      }
    }
    return next;
  },
});

/** Builds the gutter model of one git_blame answer. */
export function blameData(
  hunks: GitBlameHunk[],
  commits: Record<string, GitBlameCommit>,
  meta: { partial: boolean; relPath: string; rev: string | null },
  language: Language,
  nowMs = Date.now(),
): BlameData {
  const ids: string[] = [];
  const index = new Map<string, number>();
  const hunkSlot = new Int32Array(hunks.length);
  hunks.forEach((hunk, i) => {
    if (!hunk.commit || !commits[hunk.commit]) {
      hunkSlot[i] = KEY_UNCOMMITTED;
      return;
    }
    let slot = index.get(hunk.commit);
    if (slot === undefined) {
      slot = ids.length;
      ids.push(hunk.commit);
      index.set(hunk.commit, slot);
    }
    hunkSlot[i] = slot;
  });
  const times = ids.map((id) => commits[id].time * 1000);
  const tiers = ageTiers(times);
  const slots = ids.map((id, i) => ({
    commit: commits[id],
    timeMs: times[i],
    tier: tiers[i],
    date: formatBlameDate(times[i], nowMs, language),
    // The full name: the cell cuts it with an ellipsis when the column is narrower.
    author: commits[id].author.trim() || "?",
  }));
  return { hunks, hunkSlot, slots, partial: meta.partial, relPath: meta.relPath, rev: meta.rev };
}

/** Width for data: never narrower than before, so a full answer does not jitter. */
export function widthFor(data: BlameData, labels: BlameLabels, previous: number): number {
  const width = blameWidthCh(
    data.slots.map((slot) => slot.date),
    data.slots.map((slot) => slot.author),
    [labels.uncommitted, labels.unsaved],
  );
  return Math.max(previous === DEFAULT_WIDTH_CH ? 0 : previous, width);
}

/** Date column width in "ch" for data (cells align their author names on it). */
export function dateWidthFor(data: BlameData): number {
  return dateColumnCh(data.slots.map((slot) => slot.date));
}

/** Display key of a line (1-based): a slot, KEY_UNCOMMITTED, KEY_UNSAVED or KEY_NONE. */
export function lineKey(value: BlameValue, line: number): number {
  const { map, data } = value;
  if (!map || !data || line < 1 || line > map.owner.length) return KEY_NONE;
  const owner = map.owner[line - 1];
  if (owner < 0) return owner;
  return data.hunkSlot[owner] ?? KEY_NONE;
}

/** The run of lines around `line` with the same display key. */
export function blockAround(value: BlameValue, doc: Text, line: number): { from: number; to: number; key: number } {
  const key = lineKey(value, line);
  let from = line;
  let to = line;
  while (from > 1 && lineKey(value, from - 1) === key) from -= 1;
  while (to < doc.lines && lineKey(value, to + 1) === key) to += 1;
  return { from, to, key };
}

/** Commit, path and line inside that commit of an editor line, when committed. */
export function lineOrigin(
  value: BlameValue,
  line: number,
): { commit: GitBlameCommit; origPath: string; origLine: number } | null {
  const { map, data } = value;
  if (!map || !data || line < 1 || line > map.owner.length) return null;
  const owner = map.owner[line - 1];
  if (owner < 0) return null;
  const hunk = data.hunks[owner];
  const slot = data.hunkSlot[owner];
  if (!hunk || slot < 0) return null;
  const savedLine = map.saved[line - 1];
  return {
    commit: data.slots[slot].commit,
    origPath: hunk.origPath,
    origLine: hunk.origStartLine + Math.max(0, savedLine - hunk.startLine),
  };
}
