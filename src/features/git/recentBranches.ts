import type { GitWorktree } from "@/types";

/**
 * Recent branches of the branch switcher, shared by every worktree of one
 * repository. Keyed by the repository's main worktree path (the stable
 * identity every linked worktree reports), so a switch made in one worktree
 * is offered in all of them.
 *
 * v2 historically keyed this store by the checkout path, which split a
 * linked worktree from its main checkout. Those entries are still read and
 * folded into the repository key the first time they are seen.
 */
export const RECENT_KEY = "lume.git.recentBranches.v2";
export const RECENT_LIMIT = 5;
export const RECENT_REPOS_LIMIT = 50;

export type RecentStore = Record<string, string[]>;

function readRecentStore(): RecentStore {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(RECENT_KEY) : null;
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const store: RecentStore = {};
    for (const [repo, names] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(names)) continue;
      store[repo] = names
        .filter((item): item is string => typeof item === "string")
        .slice(0, RECENT_LIMIT + 1);
    }
    return store;
  } catch {
    return {};
  }
}

/**
 * The repository key for a branch list: the main worktree's path. Falls back
 * to the current root when the payload has no worktree list (plain folders,
 * older mocks), so single-checkout behaviour is unchanged.
 */
export function recentRepoKey(
  worktrees: readonly GitWorktree[] | undefined,
  fallback: string | null,
): string | null {
  return worktrees?.find((worktree) => worktree.isMain)?.path ?? fallback;
}

/**
 * Recent branches for a repository. `legacyPaths` are the checkout paths that
 * older versions keyed separately (the main path plus each linked worktree);
 * their lists are merged, newest list first, until they are migrated away on
 * the next switch.
 */
export function readRecentBranches(
  repo: string | null,
  legacyPaths: readonly (string | null | undefined)[] = [],
): string[] {
  if (!repo) return [];
  const store = readRecentStore();
  const merged = [...(store[repo] ?? [])];
  for (const legacy of legacyPaths) {
    if (!legacy || legacy === repo) continue;
    for (const name of store[legacy] ?? []) {
      if (!merged.includes(name)) merged.push(name);
    }
  }
  return merged.slice(0, RECENT_LIMIT + 1);
}

/**
 * Remember a switch from `previous` to `next` in this repository. Both are
 * kept so the branch the user just left is one click away (like `git switch -`);
 * the popover hides whichever one is current.
 */
export function rememberSwitch(
  repo: string,
  previous: string | null,
  next: string,
  legacyPaths: readonly (string | null | undefined)[] = [],
): string[] {
  const head = previous && previous !== next ? [next, previous] : [next];
  const names = [
    ...head,
    ...readRecentBranches(repo, legacyPaths).filter((name) => !head.includes(name)),
  ].slice(0, RECENT_LIMIT + 1);
  try {
    const store = readRecentStore();
    delete store[repo];
    for (const legacy of legacyPaths) {
      if (legacy && legacy !== repo) delete store[legacy];
    }
    // Most recently used repository last; drop the oldest beyond the cap.
    const entries = [...Object.entries(store), [repo, names] as const].slice(-RECENT_REPOS_LIMIT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // A broken storage must never break branch switching.
  }
  return names;
}
