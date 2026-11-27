/**
 * Per-file view state that survives tab switches and restarts: cursor,
 * scroll offset and CodeMirror folds, keyed by absolute file path.
 *
 * VS Code restores the editor position after a restart, and ⇧⌘T brings a
 * closed tab back where it was. The session file already stores reading
 * offsets per runtime tab id; this store is path keyed so a relocated tab (or
 * a new tab id after a restart) still finds its place, and it carries the
 * cursor and the folded ranges the reading map never had.
 *
 * Bounded to the most recently used VIEW_STATE_LIMIT files. Malformed or
 * expired entries are dropped instead of restored ("失效直接丢弃"): a stale
 * line count or fold range never throws, it just does not apply.
 */

export interface FoldRange {
  /** 1-based first line of the folded block. */
  from: number;
  /** 1-based last line of the folded block. */
  to: number;
}

export interface SessionViewState {
  /** 1-based cursor line. */
  line: number;
  /** 1-based cursor column, in UTF-16 code units like CodeMirror. */
  column: number;
  /** Editor scroll offset in CSS pixels. */
  scrollTop: number;
  /** Folded blocks, oldest first. */
  folds: FoldRange[];
  /** Epoch ms of the last write; drives eviction and expiry. */
  updatedAt: number;
}

export type ViewStateMap = Record<string, SessionViewState>;

/** Most files remembered at once (the session remembers the recent ones only). */
export const VIEW_STATE_LIMIT = 200;

/** Older entries are dropped: a month-old position is rarely still wanted. */
export const VIEW_STATE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30;

export const VIEW_STATE_STORAGE_KEY = "lume.code.viewState.v1";

const MAX_LINE = 10_000_000;
const MAX_SCROLL = 100_000_000;
const MAX_FOLDS = 5_000;

function wholeNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function normalizeFolds(raw: unknown): FoldRange[] {
  if (!Array.isArray(raw)) return [];
  const folds: FoldRange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const from = wholeNumber((item as FoldRange).from, 1, MAX_LINE);
    const to = wholeNumber((item as FoldRange).to, 1, MAX_LINE);
    if (from === null || to === null || to <= from) continue;
    folds.push({ from, to });
    if (folds.length >= MAX_FOLDS) break;
  }
  // A later fold that sits inside an earlier one is redundant; drop it so a
  // restored view never double-folds a block.
  folds.sort((a, b) => a.from - b.from || b.to - a.to);
  const kept: FoldRange[] = [];
  for (const fold of folds) {
    const previous = kept[kept.length - 1];
    if (previous && fold.from >= previous.from && fold.to <= previous.to) continue;
    kept.push(fold);
  }
  return kept;
}

/** One persisted record, or null when it is not restorable. */
export function normalizeViewState(raw: unknown): SessionViewState | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<SessionViewState>;
  const line = wholeNumber(record.line, 1, MAX_LINE);
  const column = wholeNumber(record.column, 1, MAX_LINE);
  const scrollTop = wholeNumber(record.scrollTop, 0, MAX_SCROLL);
  const updatedAt = wholeNumber(record.updatedAt, 0, Number.MAX_SAFE_INTEGER);
  if (line === null || column === null || scrollTop === null || updatedAt === null) return null;
  return { line, column, scrollTop, folds: normalizeFolds(record.folds), updatedAt };
}

/** Parse the stored JSON, dropping keys and records that do not validate. */
export function decodeViewStates(raw: string | null): ViewStateMap {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const map: ViewStateMap = {};
  for (const [path, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!path || !path.startsWith("/")) continue;
    const state = normalizeViewState(value);
    if (state) map[path] = state;
  }
  return map;
}

export function encodeViewStates(map: ViewStateMap): string {
  return JSON.stringify(map);
}

/**
 * Drop records that lost the age race, then keep the newest limit entries.
 * Returns the same object when nothing changed so callers can skip a write.
 */
export function pruneViewStates(
  map: ViewStateMap,
  now: number,
  limit: number = VIEW_STATE_LIMIT,
  maxAge: number = VIEW_STATE_MAX_AGE_MS,
): ViewStateMap {
  const entries = Object.entries(map).filter(([, state]) => now - state.updatedAt <= maxAge);
  if (entries.length === Object.keys(map).length && entries.length <= limit) return map;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const pruned: ViewStateMap = {};
  for (const [path, state] of entries.slice(0, limit)) pruned[path] = state;
  return pruned;
}

function storage(): Storage | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage;
}

/** Every remembered file, for tests and diagnostics. */
export function loadViewStates(): ViewStateMap {
  const target = storage();
  if (!target) return {};
  return decodeViewStates(target.getItem(VIEW_STATE_STORAGE_KEY));
}

export function loadViewState(path: string): SessionViewState | null {
  if (!path) return null;
  const map = loadViewStates();
  const state = map[path];
  if (!state) return null;
  if (Date.now() - state.updatedAt > VIEW_STATE_MAX_AGE_MS) return null;
  return state;
}

export function saveViewState(path: string, state: SessionViewState): void {
  const target = storage();
  if (!target || !path) return;
  const map = loadViewStates();
  map[path] = state;
  const pruned = pruneViewStates(map, Date.now());
  try {
    target.setItem(VIEW_STATE_STORAGE_KEY, encodeViewStates(pruned));
  } catch {
    // A full or disabled localStorage must never break the editor.
  }
}

/** Forget one file (a deleted file's position is meaningless). */
export function forgetViewState(path: string): void {
  const target = storage();
  if (!target || !path) return;
  const map = loadViewStates();
  if (!(path in map)) return;
  delete map[path];
  try {
    target.setItem(VIEW_STATE_STORAGE_KEY, encodeViewStates(map));
  } catch {
    // best effort
  }
}
