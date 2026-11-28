import type { StateCreator, StoreApi, UseBoundStore } from "zustand";
import type { GitDiff, GitStatusEntry, PersistedReview, PersistedReviewMark, Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { normalizeSlashes } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { schedulePersist } from "@/store/persistence";
import { rootPathForFile, rootsOf } from "@/store/workspaceRoots";

/*
 * "Viewed" marks for reviewing changes (docs/GIT.md, "Review progress").
 *
 * A mark is keyed by root path + root-relative file path and remembers a
 * fingerprint of the file's HEAD..worktree diff. Staging does not change that
 * diff, so a mark survives stage / unstage; a new edit (an agent touching the
 * file again) does, and the mark turns into a "changed since viewed" flag.
 * Only fingerprints are persisted, never content.
 */

export const REVIEW_MAX_PER_ROOT = 500;
export const REVIEW_MAX_ROOTS = 50;
const MAX_PATH_LENGTH = 1024;
const FINGERPRINT = /^[0-9a-f]{16}$/;

export type ReviewMark = PersistedReviewMark;
/** Root path -> relative path -> mark. */
export type ReviewMarks = Record<string, Record<string, ReviewMark>>;
/** Root path -> relative path -> true when the file changed after it was viewed. */
export type ReviewStale = Record<string, Record<string, true>>;

/** 64-bit FNV-1a over two 32-bit lanes; stable across sessions, not a security hash. */
export function diffFingerprint(diff: Pick<GitDiff, "original" | "modified" | "binary" | "status">): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  const feed = (text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ code, 0x01000193 + 0x200) >>> 0;
    }
    // Field separator that never occurs in UTF-16 text from a file.
    h1 = Math.imul(h1 ^ 0xffff, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ 0xfffe, 0x01000193 + 0x200) >>> 0;
  };
  feed(diff.status);
  feed(diff.binary ? "1" : "0");
  feed(diff.original);
  feed(diff.modified);
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function validRelPath(path: string): boolean {
  if (!path || path.length > MAX_PATH_LENGTH) return false;
  const clean = normalizeSlashes(path);
  if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) return false;
  return !clean.split("/").some((part) => part === ".." || part === "" || part.toLowerCase() === ".git");
}

function newestAt(marks: Record<string, ReviewMark>): number {
  let newest = 0;
  for (const mark of Object.values(marks)) newest = Math.max(newest, mark.at);
  return newest;
}

/** Keep the newest marks: at most REVIEW_MAX_PER_ROOT per root, REVIEW_MAX_ROOTS roots. */
export function capReviewMarks(marks: ReviewMarks): ReviewMarks {
  const roots = Object.entries(marks)
    .filter(([, files]) => Object.keys(files).length > 0)
    .sort((a, b) => newestAt(b[1]) - newestAt(a[1]))
    .slice(0, REVIEW_MAX_ROOTS);
  const next: ReviewMarks = {};
  for (const [root, files] of roots) {
    const entries = Object.entries(files);
    next[root] =
      entries.length <= REVIEW_MAX_PER_ROOT
        ? files
        : Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, REVIEW_MAX_PER_ROOT));
  }
  return next;
}

/**
 * Read persisted marks. Anything malformed (old format, damaged file, foreign
 * JSON) is dropped rather than thrown, so a bad blob can never stall startup.
 */
export function normalizePersistedReview(raw: unknown): ReviewMarks {
  try {
    if (!raw || typeof raw !== "object") return {};
    const value = raw as Partial<PersistedReview>;
    if (value.version !== 1 || !value.roots || typeof value.roots !== "object" || Array.isArray(value.roots)) {
      return {};
    }
    const marks: ReviewMarks = {};
    for (const [root, files] of Object.entries(value.roots)) {
      if (typeof root !== "string" || !root || root.length > MAX_PATH_LENGTH) continue;
      if (!files || typeof files !== "object" || Array.isArray(files)) continue;
      const kept: Record<string, ReviewMark> = {};
      for (const [relPath, mark] of Object.entries(files as Record<string, unknown>)) {
        if (!validRelPath(relPath) || !mark || typeof mark !== "object") continue;
        const { fp, at } = mark as Partial<ReviewMark>;
        if (typeof fp !== "string" || !FINGERPRINT.test(fp)) continue;
        if (typeof at !== "number" || !Number.isFinite(at) || at < 0) continue;
        kept[relPath] = { fp, at };
      }
      if (Object.keys(kept).length > 0) marks[root] = kept;
    }
    return capReviewMarks(marks);
  } catch {
    return {};
  }
}

export function serializeReview(marks: ReviewMarks): PersistedReview {
  return { version: 1, roots: capReviewMarks(marks) };
}

export interface ReviewFile {
  relPath: string;
  path: string;
  status: GitStatusEntry["status"];
}

const SECTION_ORDER = (entry: GitStatusEntry) =>
  entry.status === "conflicted" ? 3 : entry.staged ? 0 : entry.status === "untracked" ? 2 : 1;

/**
 * Files of one root in Changes-pane order (staged, unstaged, untracked,
 * conflicted; by path inside a section). A file that is both staged and
 * edited again counts once, at its first section.
 */
export function reviewFiles(entries: readonly GitStatusEntry[]): ReviewFile[] {
  const sorted = [...entries].sort(
    (a, b) =>
      SECTION_ORDER(a) - SECTION_ORDER(b) || a.relPath.toLowerCase().localeCompare(b.relPath.toLowerCase()),
  );
  const seen = new Set<string>();
  const files: ReviewFile[] = [];
  for (const entry of sorted) {
    if (seen.has(entry.relPath)) continue;
    seen.add(entry.relPath);
    files.push({ relPath: entry.relPath, path: entry.path, status: entry.status });
  }
  return files;
}

export interface ReviewProgress {
  total: number;
  viewed: number;
  stale: number;
}

export function reviewProgress(
  files: readonly ReviewFile[],
  marks: Record<string, ReviewMark> | undefined,
  stale: Record<string, true> | undefined,
): ReviewProgress {
  let viewed = 0;
  let changed = 0;
  for (const file of files) {
    if (marks?.[file.relPath]) viewed += 1;
    else if (stale?.[file.relPath]) changed += 1;
  }
  return { total: files.length, viewed, stale: changed };
}

export interface ReviewTarget {
  rootPath: string;
  file: ReviewFile;
}

/** Every reviewable file of a workspace, root by root (available Git roots only). */
export function workspaceReviewList(
  workspace: Workspace,
  rootGitStatus: Record<string, GitStatusEntry[]>,
): ReviewTarget[] {
  const list: ReviewTarget[] = [];
  for (const root of rootsOf(workspace)) {
    if (root.available === false || !root.isGit) continue;
    for (const file of reviewFiles(rootGitStatus[root.id] ?? [])) list.push({ rootPath: root.path, file });
  }
  return list;
}

/**
 * The next (or previous) file after `current`, wrapping around. With
 * `onlyUnviewed` the walk skips viewed files; null when nothing qualifies.
 */
export function findReviewTarget(
  list: readonly ReviewTarget[],
  current: { rootPath: string; relPath: string } | null,
  direction: 1 | -1,
  marks: ReviewMarks,
  onlyUnviewed: boolean,
): ReviewTarget | null {
  if (list.length === 0) return null;
  const at = current
    ? list.findIndex((item) => item.rootPath === current.rootPath && item.file.relPath === current.relPath)
    : -1;
  for (let step = 1; step <= list.length; step += 1) {
    const index = at < 0
      ? (direction === 1 ? step - 1 : list.length - step)
      : (at + direction * step + list.length * 2) % list.length;
    const item = list[index];
    if (at >= 0 && index === at) continue;
    if (onlyUnviewed && marks[item.rootPath]?.[item.file.relPath]) continue;
    return item;
  }
  return null;
}

/** True when an fs-change path (relative or absolute) touches `relPath` under `rootPath`. */
export function changeTouches(changed: string, relPath: string, rootPath: string): boolean {
  const path = normalizeSlashes(changed).replace(/\/+$/, "");
  const root = normalizeSlashes(rootPath).replace(/\/+$/, "");
  if (path === relPath || path === root + "/" + relPath) return true;
  if (path.endsWith("/" + relPath)) return true;
  // A directory event covers the files below it.
  const relDir = path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
  return relPath.startsWith(relDir + "/");
}

export type ReviewStepResult = "opened" | "done" | "none";

export interface ReviewSlice {
  reviewMarks: ReviewMarks;
  reviewStale: ReviewStale;
  /** Bumped when stepping finds every changed file viewed (the Git pane answers it). */
  reviewDoneToken: number;
  /** Mark a file viewed; reads its diff unless one is given. False when the diff cannot be read. */
  markReviewed: (rootPath: string, relPath: string, diff?: GitDiff | null) => Promise<boolean>;
  unmarkReviewed: (rootPath: string, relPath: string) => void;
  /** Flip the mark of one file (list checkbox, context menu, ⌥V). */
  toggleReviewed: (rootPath: string, relPath: string) => Promise<boolean>;
  clearReviewed: (rootPath: string) => void;
  /** ⌥V: flip the mark of the focused working-tree diff tab's file. */
  toggleFocusedReviewed: () => Promise<boolean>;
  hydrateReview: (raw: unknown) => void;
  /** Re-read the diffs of marked files; a changed diff turns the mark into "changed since viewed". */
  revalidateReview: (rootPath: string, relPaths?: string[]) => Promise<void>;
  /**
   * Open the next / previous changed file of the active workspace, after the
   * focused diff tab. `markCurrent` marks that tab's file first.
   */
  reviewStep: (
    direction: 1 | -1,
    options?: { onlyUnviewed?: boolean; markCurrent?: boolean; diff?: GitDiff | null },
  ) => Promise<ReviewStepResult>;
}

function withoutKey<T>(record: Record<string, T> | undefined, key: string): Record<string, T> | undefined {
  if (!record || !(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function setRoot<T>(all: Record<string, Record<string, T>>, root: string, files: Record<string, T> | undefined) {
  const next = { ...all };
  if (files && Object.keys(files).length > 0) next[root] = files;
  else delete next[root];
  return next;
}

/** Focused working-tree diff tab, as root + relative path. */
function currentReviewFile(state: AppState): { rootPath: string; relPath: string; workspace: Workspace } | null {
  // Same rule as focusedTabIdOf (tabHelpers pulls in i18n, which would make
  // this module part of an import cycle with appStore in unit tests).
  const secondary =
    state.focusedPane === "secondary" && state.secondaryTabId && state.tabs.some((tab) => tab.id === state.secondaryTabId)
      ? state.secondaryTabId
      : null;
  const id = secondary ?? state.activeTabId;
  const tab = id ? state.tabs.find((item) => item.id === id) : undefined;
  if (!tab || tab.target.kind !== "git-diff" || tab.target.commitId) return null;
  const workspace = state.workspaces.find((item) => item.id === tab.workspaceId);
  if (!workspace) return null;
  return { rootPath: rootPathForFile(workspace, tab.target.path), relPath: tab.target.relPath, workspace };
}

const REVALIDATE_CONCURRENCY = 4;

type DiffReader = (rootPath: string, relPath: string) => Promise<GitDiff>;
let readWorktreeDiff: DiffReader = (rootPath, relPath) => api.gitWorktreeDiff(rootPath, relPath);
/** Unit-test seam: replace how marked files' diffs are read. */
export function setReviewDiffReader(reader: DiffReader | null): void {
  readWorktreeDiff = reader ?? ((rootPath, relPath) => api.gitWorktreeDiff(rootPath, relPath));
}

export const createReviewSlice: StateCreator<AppState, [], [], ReviewSlice> = (set, get) => ({
  reviewMarks: {},
  reviewStale: {},
  reviewDoneToken: 0,

  async markReviewed(rootPath, relPath, diff) {
    let source = diff ?? null;
    if (!source) {
      try {
        source = await readWorktreeDiff(rootPath, relPath);
      } catch {
        return false;
      }
    }
    const fp = diffFingerprint(source);
    set((state) => ({
      reviewMarks: capReviewMarks(
        setRoot(state.reviewMarks, rootPath, { ...(state.reviewMarks[rootPath] ?? {}), [relPath]: { fp, at: Date.now() } }),
      ),
      reviewStale: setRoot(state.reviewStale, rootPath, withoutKey(state.reviewStale[rootPath], relPath)),
    }));
    schedulePersist();
    return true;
  },

  unmarkReviewed(rootPath, relPath) {
    set((state) => ({
      reviewMarks: setRoot(state.reviewMarks, rootPath, withoutKey(state.reviewMarks[rootPath], relPath)),
      reviewStale: setRoot(state.reviewStale, rootPath, withoutKey(state.reviewStale[rootPath], relPath)),
    }));
    schedulePersist();
  },

  async toggleReviewed(rootPath, relPath) {
    if (get().reviewMarks[rootPath]?.[relPath]) {
      get().unmarkReviewed(rootPath, relPath);
      return true;
    }
    return get().markReviewed(rootPath, relPath);
  },

  clearReviewed(rootPath) {
    set((state) => ({
      reviewMarks: setRoot(state.reviewMarks, rootPath, undefined),
      reviewStale: setRoot(state.reviewStale, rootPath, undefined),
    }));
    schedulePersist();
  },

  async toggleFocusedReviewed() {
    const current = currentReviewFile(get());
    if (!current) return false;
    return get().toggleReviewed(current.rootPath, current.relPath);
  },

  hydrateReview(raw) {
    verifiedRoots.clear();
    set({ reviewMarks: normalizePersistedReview(raw), reviewStale: {} });
  },

  async revalidateReview(rootPath, relPaths) {
    const marks = get().reviewMarks[rootPath];
    if (!marks) return;
    const targets = (relPaths ?? Object.keys(marks)).filter((rel) => marks[rel]);
    for (let start = 0; start < targets.length; start += REVALIDATE_CONCURRENCY) {
      const chunk = targets.slice(start, start + REVALIDATE_CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async (relPath) => {
          const before = get().reviewMarks[rootPath]?.[relPath];
          if (!before) return null;
          try {
            const diff = await readWorktreeDiff(rootPath, relPath);
            return { relPath, before, fp: diffFingerprint(diff) };
          } catch {
            // Unreadable right now (mid-write, removed): keep the mark.
            return null;
          }
        }),
      );
      const changed = results.filter(
        (result): result is NonNullable<typeof result> =>
          result !== null &&
          result.fp !== result.before.fp &&
          // A newer mark (made while the diff was read) wins.
          get().reviewMarks[rootPath]?.[result.relPath] === result.before,
      );
      if (changed.length === 0) continue;
      set((state) => {
        let files: Record<string, ReviewMark> | undefined = state.reviewMarks[rootPath];
        let stale: Record<string, true> = state.reviewStale[rootPath] ?? {};
        for (const result of changed) {
          files = withoutKey(files, result.relPath);
          stale = { ...stale, [result.relPath]: true };
        }
        return {
          reviewMarks: setRoot(state.reviewMarks, rootPath, files),
          reviewStale: setRoot(state.reviewStale, rootPath, stale),
        };
      });
      schedulePersist();
    }
  },

  async reviewStep(direction, options = {}) {
    const state = get();
    const current = currentReviewFile(state);
    const workspace =
      current?.workspace ?? state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null;
    if (!workspace) return "none";
    if (options.markCurrent && current) {
      await get().markReviewed(current.rootPath, current.relPath, options.diff ?? null);
    }
    const latest = get();
    const list = workspaceReviewList(workspace, latest.rootGitStatus);
    const target = findReviewTarget(
      list,
      current ? { rootPath: current.rootPath, relPath: current.relPath } : null,
      direction,
      latest.reviewMarks,
      options.onlyUnviewed === true,
    );
    if (target) {
      latest.openDiff(target.file.path, target.file.status, undefined, workspace.id);
      return "opened";
    }
    const allViewed =
      list.length > 0 && list.every((item) => latest.reviewMarks[item.rootPath]?.[item.file.relPath]);
    if (allViewed) {
      set((s) => ({ reviewDoneToken: s.reviewDoneToken + 1 }));
      latest.setSidebarView("git");
      return "done";
    }
    return "none";
  },
});

/** Roots whose marks were re-checked against disk once this session. */
const verifiedRoots = new Set<string>();

/**
 * Keep marks honest without polling: re-check marked files a filesystem batch
 * touched, re-check every mark of a root once when its status first loads
 * (edits made while Lume was closed), and drop marks of files that left the
 * Changes list (committed, discarded, reverted).
 */
export function installReviewWatch(store: UseBoundStore<StoreApi<AppState>>): void {
  store.subscribe((state, previous) => {
    if (Object.keys(state.reviewMarks).length === 0 && Object.keys(state.reviewStale).length === 0) return;
    for (const workspace of state.workspaces) {
      const roots = rootsOf(workspace).filter((root) => root.available !== false && root.isGit);
      const fsChanged = state.fsRevision[workspace.id] !== previous.fsRevision[workspace.id];
      const changedPaths = fsChanged ? (state.fsChangedPaths[workspace.id] ?? []) : [];
      for (const root of roots) {
        const marks = state.reviewMarks[root.path];
        const status = state.rootGitStatus[root.id];
        if (status && state.rootGitInfo[root.id] && status !== previous.rootGitStatus[root.id]) {
          pruneLeftFiles(store, root.path, status);
        }
        if (!marks) continue;
        if (status && state.rootGitInfo[root.id] && !verifiedRoots.has(root.path)) {
          verifiedRoots.add(root.path);
          void state.revalidateReview(root.path);
          continue;
        }
        if (changedPaths.length > 0) {
          const touched = Object.keys(marks).filter((rel) =>
            changedPaths.some((path) => changeTouches(path, rel, root.path)),
          );
          if (touched.length > 0) void state.revalidateReview(root.path, touched);
        }
      }
    }
  });
}

function pruneLeftFiles(store: UseBoundStore<StoreApi<AppState>>, rootPath: string, status: GitStatusEntry[]) {
  const state = store.getState();
  const marks = state.reviewMarks[rootPath];
  const stale = state.reviewStale[rootPath];
  if (!marks && !stale) return;
  const present = new Set(status.map((entry) => entry.relPath));
  const keep = <T>(files: Record<string, T> | undefined) => {
    if (!files) return files;
    const kept = Object.fromEntries(Object.entries(files).filter(([rel]) => present.has(rel)));
    return Object.keys(kept).length === Object.keys(files).length ? files : kept;
  };
  const nextMarks = keep(marks);
  const nextStale = keep(stale);
  if (nextMarks === marks && nextStale === stale) return;
  store.setState({
    reviewMarks: setRoot(state.reviewMarks, rootPath, nextMarks),
    reviewStale: setRoot(state.reviewStale, rootPath, nextStale),
  });
  schedulePersist();
}
