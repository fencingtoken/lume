import { GIT_WORKTREE_REV, type GitRangeMode, type TabTarget } from "@/types";

/**
 * Pure helpers for the branch / commit range comparison tab (src/features/git/CompareView.tsx).
 * The tab compares an old side (base, or its merge base with head) with a new
 * side (head: a branch, a commit or the working tree). See docs/GIT.md.
 */

export type RangeTarget = Extract<TabTarget, { kind: "git-range" }>;

const SHA = /^[0-9a-f]{12,40}$/i;

/** "feature/x" stays as is; a full or long commit id shows as 7 characters. */
export function revLabel(rev: string, worktreeLabel: string): string {
  if (rev === GIT_WORKTREE_REV) return worktreeLabel;
  return SHA.test(rev) ? rev.slice(0, 7) : rev;
}

export function rangeTabId(target: RangeTarget): string {
  return "range:" + target.rootPath + ":" + target.mode + ":" + target.base + "\u0000" + target.head;
}

/** Tab title: the side under review first ("feature ↔ main"). */
export function rangeTitle(target: RangeTarget): string {
  return target.headLabel + " ↔ " + target.baseLabel;
}

export interface RangeInput {
  rootPath: string;
  base: string;
  head: string;
  mode?: GitRangeMode;
  baseLabel?: string;
  headLabel?: string;
}

export function rangeTarget(input: RangeInput, worktreeLabel: string): RangeTarget {
  return {
    kind: "git-range",
    rootPath: input.rootPath,
    base: input.base,
    head: input.head,
    mode: input.mode ?? "mergeBase",
    baseLabel: input.baseLabel ?? revLabel(input.base, worktreeLabel),
    headLabel: input.headLabel ?? revLabel(input.head, worktreeLabel),
  };
}

/** The other direction. The working tree can only be the new side. */
export function swappedRange(target: RangeTarget): RangeTarget | null {
  if (target.head === GIT_WORKTREE_REV || target.base === GIT_WORKTREE_REV) return null;
  return {
    ...target,
    base: target.head,
    head: target.base,
    baseLabel: target.headLabel,
    headLabel: target.baseLabel,
  };
}

export type RangeProblem =
  | { kind: "rev"; rev: string }
  | { kind: "noBase" }
  | { kind: "other"; error: unknown };

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

/**
 * GIT_REV (a branch was deleted, a commit is gone) and GIT_NO_BASE (unrelated
 * histories) get their own screen with a way out; anything else is generic.
 */
export function rangeProblem(error: unknown): RangeProblem {
  const message = messageOf(error);
  const rev = /^GIT_REV:\s*(.*)$/s.exec(message);
  if (rev) return { kind: "rev", rev: rev[1].trim() };
  if (/^GIT_NO_BASE:/.test(message)) return { kind: "noBase" };
  return { kind: "other", error };
}

/** Restored targets come from opaque JSON; only complete ones are rebuilt. */
export function isRangeTarget(target: RangeTarget): boolean {
  return (
    typeof target.rootPath === "string" &&
    target.rootPath.length > 0 &&
    typeof target.base === "string" &&
    target.base.length > 0 &&
    typeof target.head === "string" &&
    target.head.length > 0 &&
    (target.mode === "mergeBase" || target.mode === "direct")
  );
}