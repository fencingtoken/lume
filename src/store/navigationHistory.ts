import { createStore } from "zustand/vanilla";

/**
 * Go Back / Go Forward history with VS Code semantics: every definition jump,
 * outline jump or go-to-line records the place it started from; Go Back
 * returns there and parks the current place on the forward stack.
 *
 * The module stays free of React and Tauri imports so the stack logic runs in
 * the Node unit tests. Opening a location lives in the code viewer feature.
 */

/** One place the reader can return to. */
export interface NavLocation {
  workspaceId: string;
  path: string;
  /** 1-based line; absent for viewers without a cursor (Markdown, images…). */
  line?: number;
  /** 1-based character column on `line`. */
  column?: number;
  /** Dependency / stdlib source opened read-only outside the workspace roots. */
  external?: boolean;
}

export interface NavStacks {
  back: NavLocation[];
  forward: NavLocation[];
}

export type NavDirection = "back" | "forward";

export interface NavStep {
  target: NavLocation;
  /** Stacks after the step, with the current place parked on the other side. */
  stacks: NavStacks;
}

/** Bound per direction and workspace; the oldest places fall off. */
export const NAV_HISTORY_LIMIT = 50;

export const EMPTY_NAV_STACKS: NavStacks = { back: [], forward: [] };

/**
 * Two places on the same line count as one stop: returning to the line the
 * reader is already on would make Go Back look like it did nothing.
 */
export function sameNavLine(a: NavLocation, b: NavLocation): boolean {
  return a.workspaceId === b.workspaceId && a.path === b.path && (a.line ?? 0) === (b.line ?? 0);
}

function pushBounded(list: NavLocation[], location: NavLocation, limit: number): NavLocation[] {
  // Recording the top place again only refreshes its column.
  const top = list[list.length - 1];
  const base = top && sameNavLine(top, location) ? list.slice(0, -1) : list;
  const next = [...base, location];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/** A new jump leaves `from`: remember it and drop the forward branch. */
export function recordNavigation(
  stacks: NavStacks,
  from: NavLocation,
  limit: number = NAV_HISTORY_LIMIT,
): NavStacks {
  return { back: pushBounded(stacks.back, from, limit), forward: [] };
}

/**
 * Take the next place in `direction`, skipping entries on the current line.
 * `current` (when known) moves to the opposite stack so the step can be
 * reversed. Returns null when there is nowhere to go.
 */
export function stepNavigation(
  stacks: NavStacks,
  direction: NavDirection,
  current: NavLocation | null,
  limit: number = NAV_HISTORY_LIMIT,
): NavStep | null {
  const source = direction === "back" ? stacks.back : stacks.forward;
  const opposite = direction === "back" ? stacks.forward : stacks.back;
  let index = source.length - 1;
  while (index >= 0 && current && sameNavLine(source[index], current)) index -= 1;
  if (index < 0) return null;
  const remaining = source.slice(0, index);
  const parked = current ? pushBounded(opposite, current, limit) : opposite;
  return {
    target: source[index],
    stacks:
      direction === "back"
        ? { back: remaining, forward: parked }
        : { back: parked, forward: remaining },
  };
}

/** Forget every entry of a file that can no longer be opened. */
export function dropNavPath(stacks: NavStacks, workspaceId: string, path: string): NavStacks {
  const keep = (entry: NavLocation) => !(entry.workspaceId === workspaceId && entry.path === path);
  return { back: stacks.back.filter(keep), forward: stacks.forward.filter(keep) };
}

interface NavigationHistoryState {
  /** Stacks per workspace; a workspace plays the role of a VS Code window. */
  stacks: Record<string, NavStacks>;
  record: (from: NavLocation) => void;
  /** Move one step and return the place to open, or null at the end. */
  step: (workspaceId: string, direction: NavDirection, current: NavLocation | null) => NavLocation | null;
  dropPath: (workspaceId: string, path: string) => void;
}

/** Runtime only: cursor places are not worth persisting across launches. */
export const navigationHistory = createStore<NavigationHistoryState>()((set, get) => ({
  stacks: {},
  record(from) {
    set((state) => ({
      stacks: {
        ...state.stacks,
        [from.workspaceId]: recordNavigation(state.stacks[from.workspaceId] ?? EMPTY_NAV_STACKS, from),
      },
    }));
  },
  step(workspaceId, direction, current) {
    const result = stepNavigation(get().stacks[workspaceId] ?? EMPTY_NAV_STACKS, direction, current);
    if (!result) return null;
    set((state) => ({ stacks: { ...state.stacks, [workspaceId]: result.stacks } }));
    return result.target;
  },
  dropPath(workspaceId, path) {
    const current = get().stacks[workspaceId];
    if (!current) return;
    set((state) => ({
      stacks: { ...state.stacks, [workspaceId]: dropNavPath(current, workspaceId, path) },
    }));
  },
}));
