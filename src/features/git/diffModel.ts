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

export function clampCodeSize(value: number | undefined, fallback = 12.75): number {
  if (!value || !Number.isFinite(value)) return fallback;
  return Math.min(15, Math.max(11, value));
}
export type DiffMode = "split" | "unified";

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
