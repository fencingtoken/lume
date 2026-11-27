import type { Tab, TabTarget } from "@/types";

/**
 * Tab history with VS Code semantics: the most-recently-used order behind
 * ⌃Tab and "focus after close", and the stack of closed tabs behind ⇧⌘T.
 *
 * Pure functions only, so the ordering rules run in the Node unit tests; the
 * tabs slice owns the state.
 */

/** Most recent first. Bounded so a long session does not grow it forever. */
export const TAB_MRU_LIMIT = 200;

/** Closed tabs ⇧⌘T can bring back, newest last. */
export const CLOSED_TABS_LIMIT = 30;

export interface ClosedTab {
  workspaceId: string;
  target: TabTarget;
  /** Position among the workspace's tabs when it closed. */
  index: number;
  preview: boolean;
  external?: boolean;
  outside?: boolean;
}

/** Move `id` to the front of the most-recently-used list. */
export function touchMru(mru: readonly string[], id: string, limit: number = TAB_MRU_LIMIT): string[] {
  if (mru[0] === id) return mru as string[];
  const next = [id, ...mru.filter((item) => item !== id)];
  return next.length > limit ? next.slice(0, limit) : next;
}

/** Drop ids of tabs that no longer exist. Returns the same array when nothing changed. */
export function pruneMru(mru: readonly string[], live: ReadonlySet<string>): string[] {
  const next = mru.filter((id) => live.has(id));
  return next.length === mru.length ? (mru as string[]) : next;
}

/**
 * Tabs of one workspace in most-recently-used order. Tabs never activated
 * (restored but not visited yet) follow in tab-bar order.
 */
export function mruOrder<T extends Pick<Tab, "id">>(tabs: readonly T[], mru: readonly string[]): T[] {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of mru) {
    const tab = byId.get(id);
    if (tab && !seen.has(id)) {
      ordered.push(tab);
      seen.add(id);
    }
  }
  for (const tab of tabs) if (!seen.has(tab.id)) ordered.push(tab);
  return ordered;
}

/**
 * Which tab becomes active when `closing` leave a workspace: the most
 * recently used survivor (VS Code `workbench.editor.focusRecentEditorAfterClose`),
 * else the right neighbour of the first closed tab, else the left one.
 * `avoid` (the split pane's tab) is only chosen when nothing else is left.
 */
export function nextActiveAfterClose(
  workspaceTabs: readonly Pick<Tab, "id">[],
  closing: ReadonlySet<string>,
  mru: readonly string[],
  avoid?: string | null,
): string | null {
  const survivors = workspaceTabs.filter((tab) => !closing.has(tab.id));
  if (survivors.length === 0) return null;
  const ordered = mruOrder(survivors, mru.filter((id) => !closing.has(id)));
  const recent = mru.find((id) => !closing.has(id) && id !== avoid && survivors.some((tab) => tab.id === id));
  if (recent) return recent;
  const first = workspaceTabs.findIndex((tab) => closing.has(tab.id));
  const right = workspaceTabs.slice(first + 1).find((tab) => !closing.has(tab.id) && tab.id !== avoid);
  if (right) return right.id;
  const left = [...workspaceTabs.slice(0, Math.max(0, first))].reverse().find((tab) => tab.id !== avoid);
  if (left) return left.id;
  return ordered[0]?.id ?? null;
}

/** What a closed tab needs to come back. A file reopens at its saved view state, not an old jump target. */
export function closedTabOf(tab: Tab, index: number): ClosedTab {
  const target: TabTarget =
    tab.target.kind === "file" ? { ...tab.target, line: undefined, column: undefined } : tab.target;
  return {
    workspaceId: tab.workspaceId,
    target,
    index,
    preview: tab.preview,
    ...(tab.external ? { external: true } : {}),
    ...(tab.outside ? { outside: true } : {}),
  };
}

export function pushClosed(
  stack: readonly ClosedTab[],
  entries: readonly ClosedTab[],
  limit: number = CLOSED_TABS_LIMIT,
): ClosedTab[] {
  if (entries.length === 0) return stack as ClosedTab[];
  const next = [...stack, ...entries];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * Take the newest closed tab of `workspaceId` that is not open again.
 * Entries that are open again are dropped on the way, so repeated ⇧⌘T keeps
 * walking back through history.
 */
export function popClosed(
  stack: readonly ClosedTab[],
  workspaceId: string,
  isOpen: (entry: ClosedTab) => boolean,
): { entry: ClosedTab | null; stack: ClosedTab[] } {
  const next = [...stack];
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const entry = next[index];
    if (entry.workspaceId !== workspaceId) continue;
    next.splice(index, 1);
    if (isOpen(entry)) continue;
    return { entry, stack: next };
  }
  return { entry: null, stack: next };
}

/** Neighbour for ⇧⌘[ / ⇧⌘], wrapping at both ends like VS Code. */
export function relativeTabId(tabs: readonly Pick<Tab, "id">[], activeId: string | null, delta: number): string | null {
  if (tabs.length === 0) return null;
  const index = tabs.findIndex((tab) => tab.id === activeId);
  if (index < 0) return tabs[delta < 0 ? tabs.length - 1 : 0].id;
  const next = (((index + delta) % tabs.length) + tabs.length) % tabs.length;
  return tabs[next].id;
}

/** ⌘1…⌘8 pick the Nth tab, ⌘9 the last one (Safari, Chrome, Sublime, VS Code). */
export function tabIdForDigit(tabs: readonly Pick<Tab, "id">[], digit: number): string | null {
  if (!Number.isInteger(digit) || digit < 1 || digit > 9 || tabs.length === 0) return null;
  if (digit === 9) return tabs[tabs.length - 1].id;
  return tabs[digit - 1]?.id ?? null;
}
