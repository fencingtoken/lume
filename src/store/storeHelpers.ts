// Pure helpers of appStore.ts. They stay free of React and IPC imports so the
// node --test unit suite can load them directly.
import type { GitInfo, GitStatusEntry, TabTarget } from "@/types";
import { isRangeTarget } from "@/lib/gitRange";

/**
 * Whether a persist request leaves the already scheduled write alone. Requests
 * with the same delay debounce (restart the timer). A request with another
 * delay never postpones a write that is due sooner, so a short draft flush is
 * not pushed back by a later, slower UI-state request (or a stream of them).
 */
export function keepsScheduledWrite(
  scheduled: { delay: number; dueAt: number },
  delay: number,
  dueAt: number,
): boolean {
  return delay !== scheduled.delay && scheduled.dueAt <= dueAt;
}

/** True when two flat records hold the same values (git info, status rows). */
export function sameFields(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && Object.is(left[key], right[key]));
}

/** The previous git info when a refresh reports the same values. */
export function stableGitInfo(previous: GitInfo | null | undefined, next: GitInfo | null): GitInfo | null {
  return previous && next && sameFields(previous, next) ? previous : next;
}

/** The previous status list when a refresh reports the same rows in the same order. */
export function stableGitStatus(
  previous: GitStatusEntry[] | undefined,
  next: GitStatusEntry[],
): GitStatusEntry[] {
  if (!previous || previous.length !== next.length) return next;
  return next.every((entry, index) => sameFields(entry, previous[index])) ? previous : next;
}

/** A persisted tab target the store can rebuild; the state file is opaque JSON. */
export function isRestorableTarget(target: TabTarget): boolean {
  switch (target.kind) {
    case "file":
    case "git-diff":
      return typeof target.path === "string" && target.path.length > 0 && typeof target.relPath === "string";
    case "commit":
      return typeof target.commitId === "string" && target.commitId.length > 0;
    case "file-diff":
      // A compare tab without both sides or an owner cannot be rebuilt.
      return Boolean(target.left?.path && target.right?.path && target.workspaceId);
    case "git-story":
      return typeof target.rootPath === "string" && target.rootPath.length > 0;
    case "file-rev":
      // Revision tabs are transient history views, not part of the session.
      return false;
    case "git-range":
      // Restored even if a side is gone since: the view then says so.
      return isRangeTarget(target);
    default:
      return false;
  }
}
