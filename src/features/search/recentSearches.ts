/**
 * Recent full-text queries per workspace, newest first. Kept in localStorage
 * like the recent branches of the branch switcher: a small UI memory that must
 * never block searching, so every storage failure reads as "no history".
 */
const STORAGE_KEY = "lume.search.recent.v1";
export const RECENT_SEARCH_LIMIT = 6;
/** Workspaces remembered; the least recently searched one is dropped first. */
const WORKSPACE_LIMIT = 20;
/** Longer queries are pasted snippets, not something to offer again. */
const MAX_QUERY_LENGTH = 200;

type RecentStore = Record<string, string[]>;

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readStore(): RecentStore {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: RecentStore = {};
    for (const [key, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      out[key] = list.filter((item): item is string => typeof item === "string").slice(0, RECENT_SEARCH_LIMIT);
    }
    return out;
  } catch {
    return {};
  }
}

function writeStore(store: RecentStore): void {
  try {
    const target = storage();
    if (!target) return;
    if (Object.keys(store).length === 0) target.removeItem(STORAGE_KEY);
    else target.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Quota or a disabled storage: history is optional.
  }
}

export function readRecentSearches(workspaceKey: string): string[] {
  return readStore()[workspaceKey] ?? [];
}

/** Put `query` first for this workspace (deduplicated) and return the new list. */
export function rememberSearch(workspaceKey: string, query: string): string[] {
  const text = query.trim();
  if (!text || text.length > MAX_QUERY_LENGTH) return readRecentSearches(workspaceKey);
  const store = readStore();
  const list = [text, ...(store[workspaceKey] ?? []).filter((item) => item !== text)].slice(0, RECENT_SEARCH_LIMIT);
  delete store[workspaceKey];
  // Insertion order is recency: the workspace searched last goes last.
  const entries = [...Object.entries(store), [workspaceKey, list] as const].slice(-WORKSPACE_LIMIT);
  writeStore(Object.fromEntries(entries));
  return list;
}

export function clearRecentSearches(workspaceKey: string): void {
  const store = readStore();
  if (!(workspaceKey in store)) return;
  delete store[workspaceKey];
  writeStore(store);
}
