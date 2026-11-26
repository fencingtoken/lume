// Identity-preserving helpers for git status refreshes. Pure (no React, no
// IPC) so the node --test unit suite can load them directly.
import type { GitStatusEntry } from "@/types";
import { sameFields, stableGitStatus } from "./storeHelpers";

/**
 * The next status list with every unchanged row replaced by its previous
 * object. Staging one file then changes one row's identity instead of all of
 * them, so the Changes pane re-renders only that row. Rows are matched by
 * absolute path + staged (a path can be listed once staged and once not).
 */
export function reuseGitEntries(previous: GitStatusEntry[] | undefined, next: GitStatusEntry[]): GitStatusEntry[] {
  if (!previous || previous.length === 0 || previous === next) return next;
  const byKey = new Map<string, GitStatusEntry>();
  for (const entry of previous) byKey.set(entry.path + "\0" + entry.staged, entry);
  return next.map((entry) => {
    const old = byKey.get(entry.path + "\0" + entry.staged);
    return old && sameFields(old, entry) ? old : entry;
  });
}

/** A refreshed list: the previous array when nothing changed, else reused rows. */
export function refreshedGitStatus(previous: GitStatusEntry[] | undefined, next: GitStatusEntry[]): GitStatusEntry[] {
  return stableGitStatus(previous, reuseGitEntries(previous, next));
}

/**
 * Per-root lists (in root order) plus the workspace-wide merge of them. Each
 * keeps its previous array when unchanged; the merge reuses the per-root row
 * objects, so both views share one object per unchanged row.
 */
export function refreshedRootStatuses(
  previousByRoot: Record<string, GitStatusEntry[]>,
  previousMerged: GitStatusEntry[] | undefined,
  roots: { id: string; status: GitStatusEntry[] }[],
): { byRoot: GitStatusEntry[][]; merged: GitStatusEntry[] } {
  const byRoot = roots.map((root) => refreshedGitStatus(previousByRoot[root.id], root.status));
  return { byRoot, merged: refreshedGitStatus(previousMerged, byRoot.flat()) };
}
