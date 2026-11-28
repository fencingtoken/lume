import type { GitFileStatus } from "@/types";
import type { TKey } from "@/i18n";

export const STATUS_LETTER: Record<GitFileStatus, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  untracked: "U",
  renamed: "R",
  conflicted: "C",
};

export const STATUS_LABEL_KEY: Record<GitFileStatus, TKey> = {
  modified: "git.status.modified",
  added: "git.status.added",
  deleted: "git.status.deleted",
  untracked: "git.status.untracked",
  renamed: "git.status.renamed",
  conflicted: "git.status.conflicted",
};

export interface LineStats {
  additions: number;
  deletions: number;
}

export function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.split("\n");
}

/**
 * Count added and removed lines between two texts.
 *
 * The lines shared by both ends are trimmed first, then an LCS pass runs over
 * the remaining middle. Very large rewrites fall back to a counted estimate so
 * the render path never stalls on a pathological diff.
 */
export function countLineStats(original: string, modified: string): LineStats {
  const a = splitLines(original);
  const b = splitLines(modified);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const middleA = a.slice(start, endA);
  const middleB = b.slice(start, endB);

  if (middleA.length === 0) return { additions: middleB.length, deletions: 0 };
  if (middleB.length === 0) return { additions: 0, deletions: middleA.length };
  if (middleA.length * middleB.length > 4_000_000) {
    return { additions: middleB.length, deletions: middleA.length };
  }

  const width = middleB.length;
  let previous = new Uint32Array(width + 1);
  let current = new Uint32Array(width + 1);
  for (let i = 1; i <= middleA.length; i += 1) {
    const line = middleA[i - 1];
    for (let j = 1; j <= width; j += 1) {
      current[j] =
        line === middleB[j - 1]
          ? previous[j - 1] + 1
          : Math.max(previous[j], current[j - 1]);
    }
    const swap = previous;
    previous = current;
    current = swap;
    current[0] = 0;
  }
  const common = previous[width];
  return {
    additions: middleB.length - common,
    deletions: middleA.length - common,
  };
}

export function fileDir(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index > 0 ? normalized.slice(0, index) : "";
}

export function fileBase(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

/** Same bounds as the persisted setting (11-20 px), so diff and code viewer agree. */
export function clampCodeSize(value: number | undefined, fallback = 13): number {
  if (!value || !Number.isFinite(value)) return fallback;
  return Math.min(20, Math.max(11, value));
}
export type DiffMode = "split" | "unified";

/** The shape of @codemirror/merge's Change, so this module stays import-free. */
export interface DiffChange {
  readonly fromA: number;
  readonly toA: number;
  readonly fromB: number;
  readonly toB: number;
}

type InnerDiff = (a: string, b: string) => readonly DiffChange[];
type MakeChange<C> = (fromA: number, toA: number, fromB: number, toB: number) => C;

/** Offsets where each line starts, plus the text length as the last fence. */
function lineFences(text: string): number[] {
  const fences = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) fences.push(index + 1);
  }
  if (fences[fences.length - 1] !== text.length) fences.push(text.length);
  return fences;
}

// One UTF-16 unit per distinct line, skipping the surrogate range.
const LOW_UNITS = 0xd800 - 0x100;
const MAX_DISTINCT_LINES = LOW_UNITS + (0x10000 - 0xe000);
function unitFor(index: number): string {
  return String.fromCharCode(index < LOW_UNITS ? 0x100 + index : 0xe000 + (index - LOW_UNITS));
}

/**
 * A diff that treats lines equal when they only differ in whitespace (like
 * `git diff -w`): every line becomes one character keyed by its text with all
 * whitespace removed, `inner` diffs those, and each changed block is diffed
 * again on the real text so word highlights still work. Falls back to the
 * plain diff for files with more distinct lines than there are characters.
 */
export function whitespaceInsensitiveDiff<C extends DiffChange>(
  a: string,
  b: string,
  inner: (a: string, b: string) => readonly C[],
  make: MakeChange<C>,
): C[] {
  const fencesA = lineFences(a);
  const fencesB = lineFences(b);
  const keys = new Map<string, string>();
  const encode = (text: string, fences: number[]): string | null => {
    let out = "";
    for (let line = 0; line + 1 < fences.length; line += 1) {
      const key = text.slice(fences[line], fences[line + 1]).replace(/\s+/g, "");
      let unit = keys.get(key);
      if (unit === undefined) {
        if (keys.size >= MAX_DISTINCT_LINES) return null;
        unit = unitFor(keys.size);
        keys.set(key, unit);
      }
      out += unit;
    }
    return out;
  };
  const encodedA = encode(a, fencesA);
  const encodedB = encodedA === null ? null : encode(b, fencesB);
  if (encodedA === null || encodedB === null) return [...inner(a, b)];
  const result: C[] = [];
  for (const block of (inner as InnerDiff)(encodedA, encodedB)) {
    const fromA = fencesA[block.fromA];
    const toA = fencesA[block.toA];
    const fromB = fencesB[block.fromB];
    const toB = fencesB[block.toB];
    for (const change of inner(a.slice(fromA, toA), b.slice(fromB, toB))) {
      result.push(make(change.fromA + fromA, change.toA + fromA, change.fromB + fromB, change.toB + fromB));
    }
  }
  return result;
}

const DIFF_MODE_KEY = "lume.git.diffMode";

export function readDiffMode(): DiffMode {
  try {
    return window.localStorage.getItem(DIFF_MODE_KEY) === "unified" ? "unified" : "split";
  } catch {
    return "split";
  }
}

export function writeDiffMode(mode: DiffMode): void {
  try {
    window.localStorage.setItem(DIFF_MODE_KEY, mode);
  } catch {
    // Persisting the preference is best effort.
  }
}
