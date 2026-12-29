import { DEFAULT_SETTINGS } from "@/lib/defaults";
import type {
  AppSettings,
  FileContent,
  FileNode,
  GitBranch,
  GitBranches,
  GitCommit,
  GitCommitDetail,
  GitCommitFile,
  GitDiff,
  GitInfo,
  GitStatusEntry,
  GitWorktree,
  PersistedState,
  SearchHit,
  SearchOptions,
  SearchResult,
  TabTarget,
  Workspace,
} from "@/types";
import {
  findMockFile,
  MOCK_ARCH_ORIGINAL,
  MOCK_ATLAS_FILES,
  MOCK_GROUP_ID,
  MOCK_MULTIROOT_GROUP,
  MOCK_NOTES_FILES,
  MOCK_README_ORIGINAL,
  MOCK_RESEARCH_FILES,
  MOCK_WORKSPACES,
  toFileContent,
  type MockFile,
} from "./fixtures";
import { bigTreeFiles } from "./bigtree";
import { mockApplyHunk, mockLineCounts, mockWorktreeHunks } from "./hunks";
import { mockGitRange, mockGitRangeFile } from "./gitRange";
import { rangeTabId } from "@/lib/gitRange";
import { benchListDir, benchTreeFiles } from "./bench";
import { benchCommitFiles, benchGitStatuses } from "./bench-git";
import {
  mockBlameCommit,
  mockBlameDelay,
  mockGitBlame,
  mockGitFileAt,
  mockGitLineBefore,
  type MockBlameContext,
} from "./blame";
import {
  mockUpdateCancel,
  mockUpdateCheck,
  mockUpdateDownload,
  mockUpdateInstall,
  mockUpdateLocation,
  mockUpdateRestart,
} from "./updater";

const ATLAS = "/Users/demo/atlas";
const STORAGE_KEY = "lume.mock.state.v1";

function readSavedState(): PersistedState | null {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return null;
    return JSON.parse(raw) as PersistedState;
  } catch {
    return null;
  }
}

function savedWithOverrides(saved: PersistedState): PersistedState {
  const theme = params.get("theme");
  const lang = params.get("lang");
  return {
    ...saved,
    settings: {
      ...saved.settings,
      theme: theme === "paper" || theme === "linen" || theme === "ink" || theme === "slate" ? theme : saved.settings.theme,
      language: lang === "en" ? "en" : lang === "zh" ? "zh" : saved.settings.language,
    },
  };
}
const NOTES = "/Users/demo/field-notes";

/**
 * In-memory filesystem for browser editing tests. fs_write stores text here,
 * fs_read_file / search / the tree read it back, and a stale expected mtime
 * produces the same CONFLICT error the Rust command returns.
 */
const MOCK_EDITS_KEY = "lume.mock.edits.v1";
// Initial mtimes are persisted too: a file that was never saved must report the
// same mtime after a reload, otherwise a restored draft would look like a
// conflict and the save path could not be tested (task-43).
const MOCK_MTIMES_KEY = "lume.mock.mtimes.v1";
const mockEdits = new Map<string, { content: string; mtime: number }>();
const mockMtimes = new Map<string, number>();

// sessionStorage keeps saved text across a page reload, so browser e2e can
// prove that a save really made it back to the "filesystem".
try {
  if (typeof sessionStorage !== "undefined") {
    const raw = sessionStorage.getItem(MOCK_EDITS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, { content: string; mtime: number }>;
      for (const [path, value] of Object.entries(parsed)) {
        if (typeof value?.content === "string" && typeof value?.mtime === "number") {
          mockEdits.set(path, value);
          mockMtimes.set(path, value.mtime);
        }
      }
    }
    const rawMtimes = sessionStorage.getItem(MOCK_MTIMES_KEY);
    if (rawMtimes) {
      const parsed = JSON.parse(rawMtimes) as Record<string, number>;
      for (const [path, value] of Object.entries(parsed)) {
        if (typeof value === "number" && Number.isFinite(value) && !mockMtimes.has(path)) {
          mockMtimes.set(path, value);
        }
      }
    }
  }
} catch {
  // A broken storage must never break the mock.
}

function persistMockMtimes() {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(MOCK_MTIMES_KEY, JSON.stringify(Object.fromEntries(mockMtimes)));
  } catch {
    // best effort
  }
}

function persistMockEdits() {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(MOCK_EDITS_KEY, JSON.stringify(Object.fromEntries(mockEdits)));
  } catch {
    // best effort
  }
}

function mockMtime(path: string): number {
  const edit = mockEdits.get(path);
  if (edit) return edit.mtime;
  let initial = mockMtimes.get(path);
  if (initial === undefined) {
    initial = Date.now() - 1000 * 60 * 42;
    mockMtimes.set(path, initial);
    // Stable across reloads so a restored draft's recorded mtime still matches
    // the "disk" version until a test explicitly bumps it.
    persistMockMtimes();
  }
  return initial;
}

function mockContentFor(root: string, file: MockFile): string | undefined {
  return mockEdits.get(root + "/" + file.path)?.content ?? file.content;
}

/** Test seam: pretend another program modified a mock file on disk. */
function exposeMockTouch() {
  if (typeof window === "undefined") return;
  window.__lumeMockTouch = (path: string) => {
    const next = Math.max(Date.now(), mockMtime(path) + 1000);
    const edit = mockEdits.get(path);
    if (edit) mockEdits.set(path, { content: edit.content, mtime: next });
    mockMtimes.set(path, next);
    persistMockEdits();
    persistMockMtimes();
  };
}
exposeMockTouch();

/**
 * Search & replace test seams.
 *
 * `__lumeMockExternalChangeOnNextWrite(path)` simulates another program saving
 * the file *between* the replace's fs_read_file and its fs_write, which is the
 * only way to exercise the optimistic mtime CONFLICT branch deterministically.
 * `__lumeMockResetEdits()` restores every fixture by dropping saved text.
 */
const mockWriteTouches = new Set<string>();
function exposeMockReplaceSeams() {
  if (typeof window === "undefined") return;
  window.__lumeMockExternalChangeOnNextWrite = (path: string) => {
    mockWriteTouches.add(path);
  };
  window.__lumeMockResetEdits = () => {
    mockEdits.clear();
    mockMtimes.clear();
    try {
      if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(MOCK_EDITS_KEY);
    } catch {
      // best effort
    }
  };
}
exposeMockReplaceSeams();

declare global {
  interface Window {
    /** e2e helper: bump a mock file's mtime to simulate an external save. */
    __lumeMockTouch?: (path: string) => void;
    /** e2e helper: make the next fs_write for a path report CONFLICT. */
    __lumeMockExternalChangeOnNextWrite?: (path: string) => void;
    /** e2e helper: drop every saved mock edit and restore the fixtures. */
    __lumeMockResetEdits?: () => void;
  }
}

/**
 * Branch state for the browser title-bar switcher. The mock keeps one mutable
 * list per root plus a current branch name; git_checkout mutates both exactly
 * like the Rust command (including the DIRTY rejection) so Playwright can
 * drive the whole flow without a repository on disk.
 */
interface MockBranchSeed {
  name: string;
  remote?: boolean;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
  minutesAgo: number;
}

const MOCK_BRANCH_SEEDS: Record<string, MockBranchSeed[]> = {
  "/Users/demo/atlas": [
    { name: "feat/lume-v1", upstream: "origin/feat/lume-v1", ahead: 2, minutesAgo: 90 },
    { name: "hotfix/titlebar", upstream: "origin/hotfix/titlebar", ahead: 1, minutesAgo: 120 },
    { name: "main", upstream: "origin/main", behind: 1, minutesAgo: 3 * 24 * 60 },
    { name: "experiment/reading", upstream: null, minutesAgo: 6 * 24 * 60 },
    { name: "origin/feat/lume-v1", remote: true, minutesAgo: 95 },
    { name: "origin/hotfix/titlebar", remote: true, minutesAgo: 125 },
    { name: "origin/release/1.2", remote: true, minutesAgo: 9 * 24 * 60 },
    { name: "origin/main", remote: true, minutesAgo: 3 * 24 * 60 },
    { name: "origin/experiment/reading", remote: true, minutesAgo: 6 * 24 * 60 },
  ],
  "/Users/demo/research": [
    { name: "notes-v2", upstream: "origin/notes-v2", behind: 1, minutesAgo: 60 },
    { name: "main", upstream: "origin/main", minutesAgo: 4 * 24 * 60 },
    { name: "origin/notes-v2", remote: true, minutesAgo: 65 },
    { name: "origin/main", remote: true, minutesAgo: 4 * 24 * 60 },
  ],
};

/**
 * Files a branch tracks that are untracked in the seeded atlas worktree, so a
 * switch to it is refused with OVERWRITE: like the Rust safe checkout.
 */
const MOCK_BRANCH_TRACKED_FILES: Record<string, string[]> = {
  "experiment/reading": ["docs/guide/keyboard.md", "docs/product-notes.md"],
};

const MOCK_DEFAULT_BRANCHES: Record<string, string> = {
  "/Users/demo/atlas": "feat/lume-v1",
  "/Users/demo/research": "notes-v2",
  "/Users/demo/atlas-main": "main",
  "/Users/demo/atlas-experiment": "experiment/reading",
};

/**
 * Linked worktrees of the atlas repository for `?scene=worktrees`. Every
 * other scene keeps a single main worktree so the existing branch tests and
 * fixtures stay untouched.
 */
const MOCK_WORKTREE_FIXTURES: {
  path: string;
  name: string;
  branch: string;
  head: string;
  isMain: boolean;
}[] = [
  { path: "/Users/demo/atlas", name: "atlas", branch: "feat/lume-v1", head: "1a2b3c4", isMain: true },
  { path: "/Users/demo/atlas-main", name: "atlas-main", branch: "main", head: "2b3c4d5", isMain: false },
  { path: "/Users/demo/atlas-experiment", name: "atlas-experiment", branch: "experiment/reading", head: "3c4d5e6", isMain: false },
];

function mockWorktrees(root: string): GitWorktree[] {
  if (scene !== "worktrees") return [];
  if (!MOCK_WORKTREE_FIXTURES.some((worktree) => worktree.path === root)) return [];
  // Mirrors git::repo::list_worktrees: current first, then the main worktree,
  // then the rest by folder name. dirty uses the same status list as
  // git_status, so staging/committing a worktree clears its dot.
  return MOCK_WORKTREE_FIXTURES.map((worktree) => ({
    ...worktree,
    // A checkout made in a mocked worktree moves its branch like git would.
    branch: mockCurrentBranch(worktree.path),
    isCurrent: worktree.path === root,
    dirty: mockStatusList(worktree.path).length > 0,
  })).sort(
    (a, b) =>
      Number(b.isCurrent) - Number(a.isCurrent) ||
      Number(b.isMain) - Number(a.isMain) ||
      a.name.localeCompare(b.name),
  );
}

/** Pristine copy for in-page e2e resets (the seam below mutates the fixture list). */
const PRISTINE_WORKTREE_FIXTURES = MOCK_WORKTREE_FIXTURES.map((worktree) => ({ ...worktree }));

function mockWorktreeWorkspace(path: string): Workspace | null {
  if (scene !== "worktrees") return null;
  const worktree = MOCK_WORKTREE_FIXTURES.find((item) => item.path === path && !item.isMain);
  if (!worktree) return null;
  return {
    id: path,
    name: worktree.name,
    path,
    isGit: true,
    gitBranch: mockCurrentBranch(path),
    gitRoot: path,
    addedAt: Date.now(),
    lastOpenedAt: Date.now(),
    ignore: [],
  };
}

const mockBranchLists: Record<string, GitBranch[]> = {};
const mockCurrentBranches: Record<string, string> = {};

function mockBranchList(root: string): GitBranch[] {
  const key = gitRootKey(root);
  if (!mockBranchLists[key]) {
    const now = Date.now();
    const seeds = MOCK_BRANCH_SEEDS[key] ?? MOCK_BRANCH_SEEDS["/Users/demo/atlas"];
    mockBranchLists[key] = seeds.map((seed) => ({
      name: seed.name,
      fullName: (seed.remote ? "refs/remotes/" : "refs/heads/") + seed.name,
      isRemote: Boolean(seed.remote),
      isCurrent: false,
      upstream: seed.upstream ?? null,
      ahead: seed.ahead ?? 0,
      behind: seed.behind ?? 0,
      lastCommitTime: now - seed.minutesAgo * 60_000,
    }));
  }
  return mockBranchLists[key];
}

function mockCurrentBranch(root: string): string {
  const key = gitRootKey(root);
  return (
    mockCurrentBranches[key] ??
    MOCK_DEFAULT_BRANCHES[key] ??
    MOCK_DEFAULT_BRANCHES["/Users/demo/atlas"]
  );
}

/** Current branch first, then most recent tip, mirrors git_branches. */
function mockSortedBranches(root: string): GitBranch[] {
  const current = mockCurrentBranch(root);
  return mockBranchList(root)
    .map((branch) => ({
      ...branch,
      isCurrent: !branch.isRemote && branch.name === current,
    }))
    .sort(
      (a, b) =>
        Number(b.isCurrent) - Number(a.isCurrent) ||
        b.lastCommitTime - a.lastCommitTime ||
        a.name.localeCompare(b.name),
    );
}

/**
 * e2e seam: make the mock working tree clean so branch checkout can be tested
 * after the seeded dirty state has proved the DIRTY rejection.
 */
function exposeMockCleanWorktree() {
  if (typeof window === "undefined") return;
  window.__lumeMockCleanWorktree = (workspacePath?: string, options?: { keepUntracked?: boolean }) => {
    // keepUntracked: drop only tracked changes, so the untracked-file rules of
    // git_checkout (switch allowed / OVERWRITE:) can be exercised.
    const clean = (key: string) => {
      const list = options?.keepUntracked ? mockStatusList(key) : [];
      mockGitStatuses[key] = list.filter((entry) => entry.status === "untracked");
    };
    if (workspacePath) {
      clean(gitRootKey(workspacePath));
      return;
    }
    for (const key of Object.keys(mockGitStatuses)) clean(key);
  };
}
exposeMockCleanWorktree();

/**
 * e2e seam for external worktree changes: the browser mock has no native
 * watcher, so a test mutates the fixture list and then dispatches the same
 * `.git` fs-change batch the watcher would emit. The popover should follow it
 * while still open (worktree added / removed / made dirty elsewhere).
 */
function exposeMockWorktreeOps() {
  if (typeof window === "undefined") return;
  window.__lumeMockWorktreeOp = (op) => {
    const index = MOCK_WORKTREE_FIXTURES.findIndex((worktree) => worktree.path === op.path);
    if (op.kind === "add") {
      if (index < 0) {
        MOCK_WORKTREE_FIXTURES.push({
          path: op.path,
          name: op.name ?? op.path.split("/").filter(Boolean).pop() ?? op.path,
          branch: op.branch ?? "main",
          head: op.head ?? "4d5e6f7",
          isMain: false,
        });
        // mockWorktrees reads the checkout's current branch through
        // mockCurrentBranch, which otherwise falls back to atlas's default.
        if (op.branch) mockCurrentBranches[gitRootKey(op.path)] = op.branch;
      }
    } else if (op.kind === "remove") {
      if (index >= 0 && !MOCK_WORKTREE_FIXTURES[index].isMain) MOCK_WORKTREE_FIXTURES.splice(index, 1);
    } else if (op.kind === "dirty") {
      mockGitStatuses[gitRootKey(op.path)] = op.dirty
        ? [{ rel: "README.md", status: "modified", staged: false }]
        : [];
    }
  };
}
exposeMockWorktreeOps();

/**
 * e2e page reuse: forget folders/workspaces registered by the previous in-page
 * case. A real reset (navigation) drops this module's state; the reset path
 * keeps the page, so the harness asks for it explicitly.
 */
if (typeof window !== "undefined") {
  window.__lumeMockResetSession = () => {
    mockSessionWorkspaces.clear();
    MOCK_WORKTREE_FIXTURES.splice(0, MOCK_WORKTREE_FIXTURES.length, ...PRISTINE_WORKTREE_FIXTURES.map((worktree) => ({ ...worktree })));
  };
}

declare global {
  interface Window {
    /** e2e helper: empty the mock working tree so a branch checkout succeeds. */
    __lumeMockCleanWorktree?: (workspacePath?: string, options?: { keepUntracked?: boolean }) => void;
    /** e2e helper: simulate another program adding/removing/dirtying a worktree. */
    __lumeMockWorktreeOp?: (op: {
      kind: "add" | "remove" | "dirty";
      path: string;
      name?: string;
      branch?: string;
      head?: string;
      dirty?: boolean;
    }) => void;
    /** e2e: fixed mock latency in ms; absent = random 0-5 ms. */
    __lumeE2eMockDelay?: number;
    /** e2e page reuse: drop session-registered mock workspaces. */
    __lumeMockResetSession?: () => void;
  }
}


const params = typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
const scene = params.get("scene") ?? "docs";

function settingsForScene(): AppSettings {
  const theme = params.get("theme");
  const lang = params.get("lang");
  return {
    ...DEFAULT_SETTINGS,
    theme: theme === "paper" || theme === "linen" || theme === "ink" || theme === "slate" ? theme : DEFAULT_SETTINGS.theme,
    language: lang === "en" ? "en" : "zh",
    ignorePatterns: DEFAULT_SETTINGS.ignorePatterns,
  };
}

/**
 * Mock backend latency. Real IPC is asynchronous; every call paying a fixed
 * 25 ms made the e2e suites wait for serialized round trips, so the default is
 * a random 0-5 ms. Random order still lets a slow response land after a fast
 * one, which is exactly the stale-response bug class the suites cover. Suites
 * that assert a loading state (or need a slow backend) set
 * window.__lumeE2eMockDelay to a larger value through the e2e harness.
 */
function delay<T>(value: T): Promise<T> {
  const override = typeof window !== "undefined" ? window.__lumeE2eMockDelay : undefined;
  const ms = typeof override === "number" ? override : Math.random() * 5;
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

function listForRoot(root: string): MockFile[] {
  if (root === NOTES) return MOCK_NOTES_FILES;
  if (root === "/Users/demo/research") return MOCK_RESEARCH_FILES;
  if (params.get("bigtree") === "1") return [...MOCK_ATLAS_FILES, ...bigTreeFiles()];
  if (params.get("bench")) return benchTreeFiles(String(params.get("bench")));
  return MOCK_ATLAS_FILES;
}

/**
 * Folders opened during this browser session that are not seeded fixtures
 * (an added workspace root, a parent folder opened from the single-file card).
 * The real app registers them in the Rust scope registry; the mock keeps them
 * here so fs_read_file / fs_create / search resolve paths under a newly added
 * root exactly like a seeded one.
 */
const mockSessionWorkspaces = new Map<string, Workspace>();

function mockKnownWorkspaces(): Workspace[] {
  return [...MOCK_WORKSPACES, ...mockSessionWorkspaces.values()];
}

function workspaceForPath(path: string): Workspace | undefined {
  return mockKnownWorkspaces().find(
    (workspace) => path === workspace.path || path.startsWith(workspace.path + "/"),
  );
}

function relForPath(path: string): { root: string; rel: string } {
  const workspace = workspaceForPath(path) ?? MOCK_WORKSPACES[0];
  const rel = path.startsWith(workspace.path + "/") ? path.slice(workspace.path.length + 1) : path;
  return { root: workspace.path, rel };
}

/* ------------------------------------------------------------------ */
/* In-memory file-operation overlay (create / rename / move / trash)   */
/* ------------------------------------------------------------------ */
//
// The browser build has no filesystem. Created, renamed and trashed entries
// live in this overlay so the tree, read file, index and search all agree with
// each other, and e2e can reload the page and still see the result. The shape
// mirrors the Rust rules: canonical parent required, no overwrite, no ".git",
// workspace-root protection, Trash instead of a permanent delete.

interface MockOverlayFile {
  content: string;
  kind?: "image" | "binary";
  createdAt: number;
}

const MOCK_FILEOPS_KEY = "lume.mock.fileops.v1";
const mockExtraFiles = new Map<string, MockOverlayFile>();
const mockExtraDirs = new Set<string>();
const mockRemoved = new Set<string>();
/** Seed files/dirs that were renamed; keyed old absolute path -> new absolute path. */
const mockMoves = new Map<string, string>();

interface MockOverlaySnapshot {
  files: Record<string, MockOverlayFile>;
  dirs: string[];
  removed: string[];
  moves: [string, string][];
}

try {
  if (typeof sessionStorage !== "undefined") {
    const raw = sessionStorage.getItem(MOCK_FILEOPS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as MockOverlaySnapshot;
      for (const [path, file] of Object.entries(parsed.files ?? {})) {
        if (typeof file?.content === "string") mockExtraFiles.set(path, file);
      }
      for (const dir of parsed.dirs ?? []) mockExtraDirs.add(dir);
      for (const path of parsed.removed ?? []) mockRemoved.add(path);
      for (const [from, to] of parsed.moves ?? []) mockMoves.set(from, to);
    }
  }
} catch {
  // A broken storage must never break the mock.
}

function persistMockFileOps(): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const snapshot: MockOverlaySnapshot = {
      files: Object.fromEntries(mockExtraFiles),
      dirs: Array.from(mockExtraDirs),
      removed: Array.from(mockRemoved),
      moves: Array.from(mockMoves.entries()),
    };
    sessionStorage.setItem(MOCK_FILEOPS_KEY, JSON.stringify(snapshot));
  } catch {
    // best effort
  }
}

function mapMockPath(path: string): string {
  let current = path;
  for (const [from, to] of mockMoves) {
    if (current === from || current.startsWith(from + "/")) {
      current = to + current.slice(from.length);
    }
  }
  return current;
}

function isMockRemoved(path: string): boolean {
  for (const removed of mockRemoved) {
    if (path === removed || path.startsWith(removed + "/")) return true;
  }
  return false;
}

/**
 * e2e seam: hide / restore a seed file in the mock filesystem. Hiding a path
 * makes `fs_read_file` fail like a file deleted outside Lume, which is how the
 * comparison error state is covered without a real disk.
 */
function exposeMockPathVisibility() {
  if (typeof window === "undefined") return;
  window.__lumeMockRemovePath = (path: string) => {
    mockRemoved.add(path);
    persistMockFileOps();
  };
  window.__lumeMockRestorePath = (path: string) => {
    mockRemoved.delete(path);
    persistMockFileOps();
  };
}
exposeMockPathVisibility();

declare global {
  interface Window {
    /** e2e helper: pretend a file vanished from disk. */
    __lumeMockRemovePath?: (path: string) => void;
    /** e2e helper: undo __lumeMockRemovePath. */
    __lumeMockRestorePath?: (path: string) => void;
  }
}

function mockRootOf(path: string): string {
  return workspaceForPath(path)?.path ?? MOCK_WORKSPACES[0].path;
}

interface MockEffectiveFile {
  abs: string;
  root: string;
  rel: string;
  content?: string;
  kind?: "image" | "binary";
}

/** Files the tree/read/search see right now, after edits, moves and deletes. */
function mockEffectiveFiles(root: string): MockEffectiveFile[] {
  const out: MockEffectiveFile[] = [];
  const seen = new Set<string>();
  const push = (rawAbs: string, content: string | undefined, kind?: "image" | "binary") => {
    const abs = mapMockPath(rawAbs);
    if (isMockRemoved(abs) || seen.has(abs)) return;
    if (!(abs.startsWith(root + "/"))) return;
    seen.add(abs);
    const edited = mockEdits.get(abs);
    out.push({
      abs,
      root,
      rel: abs.slice(root.length + 1),
      content: edited ? edited.content : content,
      kind,
    });
  };
  for (const file of listForRoot(root)) {
    push(root + "/" + file.path, file.content, file.kind);
  }
  for (const [abs, file] of mockExtraFiles) {
    push(abs, file.content, file.kind);
  }
  return out;
}

/** Effective files + every directory implied by them or explicitly created. */
function mockInventory(root: string): { files: Map<string, MockEffectiveFile>; dirs: Set<string> } {
  const files = new Map<string, MockEffectiveFile>();
  const dirs = new Set<string>([root]);
  const addAncestors = (abs: string) => {
    let current = dirNameOf(abs);
    while (current.length >= root.length && current.startsWith(root)) {
      dirs.add(current);
      if (current === root) break;
      const parent = dirNameOf(current);
      if (parent === current) break;
      current = parent;
    }
  };
  for (const file of mockEffectiveFiles(root)) {
    files.set(file.abs, file);
    addAncestors(file.abs);
  }
  for (const rawDir of mockExtraDirs) {
    const abs = mapMockPath(rawDir);
    if (!abs.startsWith(root + "/") || isMockRemoved(abs)) continue;
    dirs.add(abs);
    addAncestors(abs);
  }
  return { files, dirs };
}

function dirNameOf(path: string): string {
  const clean = path.replace(/\/+$/, "");
  const index = clean.lastIndexOf("/");
  return index > 0 ? clean.slice(0, index) : clean;
}

function nameOf(path: string): string {
  const clean = path.replace(/\/+$/, "");
  return clean.slice(clean.lastIndexOf("/") + 1);
}

/** Mirrors validate_entry_name in fsx.rs. */
function mockValidEntryName(name: string): boolean {
  return Boolean(
    name &&
      name !== "." &&
      name !== ".." &&
      name !== ".git" &&
      name.length <= 255 &&
      !name.includes("/") &&
      !name.includes("\\") &&
      !name.includes("\0"),
  );
}

function hasGitComponent(path: string): boolean {
  return path.split("/").includes(".git");
}

function rekeyOverlay<T>(map: Map<string, T>, from: string, to: string): void {
  for (const [key, value] of Array.from(map.entries())) {
    if (key !== from && !key.startsWith(from + "/")) continue;
    map.delete(key);
    map.set(to + key.slice(from.length), value);
  }
}

function rekeyOverlaySet(set: Set<string>, from: string, to: string): void {
  for (const key of Array.from(set)) {
    if (key !== from && !key.startsWith(from + "/")) continue;
    set.delete(key);
    set.add(to + key.slice(from.length));
  }
}

function mockNodeKind(path: string): "file" | "dir" | null {
  const root = mockRootOf(path);
  const { files, dirs } = mockInventory(root);
  if (files.has(path)) return "file";
  if (dirs.has(path)) return "dir";
  return null;
}

function mockNodeResponse(path: string, kind: "file" | "dir"): FileNode {
  const root = mockRootOf(path);
  const rel = path.startsWith(root + "/") ? path.slice(root.length + 1) : nameOf(path);
  const size =
    kind === "file"
      ? new TextEncoder().encode(
          mockEdits.get(path)?.content ?? mockExtraFiles.get(path)?.content ?? "",
        ).length
      : 0;
  return {
    name: nameOf(path),
    path,
    relPath: rel,
    kind,
    size,
    isSymlink: false,
    hidden: nameOf(path).startsWith("."),
  };
}

function mockCreate(path: string, kind: "file" | "dir"): FileNode {
  if (!path || path.includes("\0")) throw new Error("需要提供路径");
  if (!path.startsWith("/")) throw new Error("路径必须是绝对路径");
  if (hasGitComponent(path)) throw new Error("不能修改 .git 中的内容");
  const name = nameOf(path);
  if (!mockValidEntryName(name)) throw new Error("名称不能为空，也不能是 . 或 ..");
  const parent = dirNameOf(path);
  const parentKind = mockNodeKind(parent);
  if (parentKind !== "dir") throw new Error("无法访问该目录");
  if (!workspaceForPath(path)) throw new Error("This file is outside the opened workspaces");
  if (mockNodeKind(path) !== null) throw new Error("同名文件或文件夹已存在");
  // Re-creating a path that used to be a rename source must not inherit the old mapping.
  mockMoves.delete(path);
  const mtime = Math.max(Date.now(), mockMtime(path) + 1);
  if (kind === "dir") {
    mockExtraDirs.add(path);
    mockMtimes.set(path, mtime);
  } else {
    mockExtraFiles.set(path, { content: "", createdAt: mtime });
    mockMtimes.set(path, mtime);
    mockEdits.delete(path);
  }
  persistMockFileOps();
  return mockNodeResponse(path, kind);
}

function mockRename(path: string, newPath: string): FileNode {
  if (!workspaceForPath(path)) throw new Error("This file is outside the opened workspaces");
  const kind = mockNodeKind(path);
  if (!kind) throw new Error("无法访问该文件或文件夹");
  const root = workspaceForPath(path)?.path ?? mockRootOf(path);
  if (path === root) throw new Error("不能重命名或移动工作区根目录");
  if (hasGitComponent(path) || hasGitComponent(newPath)) throw new Error("不能修改 .git 中的内容");
  if (!newPath.startsWith("/")) throw new Error("目标路径必须是绝对路径");
  const name = nameOf(newPath);
  if (!mockValidEntryName(name)) throw new Error("名称不能为空，也不能是 . 或 ..");
  const parent = dirNameOf(newPath);
  if (mockNodeKind(parent) !== "dir") throw new Error("目标文件夹不存在");
  if (!workspaceForPath(parent)) throw new Error("This file is outside the opened workspaces");
  if (mockNodeKind(newPath) !== null) throw new Error("目标位置已存在同名文件或文件夹");
  if (kind === "dir" && (newPath === path || newPath.startsWith(path + "/"))) {
    throw new Error("不能把文件夹移动到它自身内部");
  }

  // Overlay-only entries are rekeyed so their identity and content survive the
  // move. Anything else (fixed fixtures, or a fixture already relocated by an
  // earlier move) is recorded in the move map so later renames chain correctly.
  const overlayOnly = mockExtraFiles.has(path) || mockExtraDirs.has(path);
  if (!overlayOnly) {
    mockMoves.set(path, newPath);
    // A cross-root move of a seeded fixture would otherwise vanish: the fixture
    // list is per root and mapped paths stop matching their source root. Seed a
    // real overlay file at the destination so the target tree/index see it.
    if (mockRootOf(newPath) !== mockRootOf(path) && kind === "file") {
      const seed = mockEffectiveFiles(mockRootOf(path)).find((entry) => entry.abs === path);
      const mtime = Math.max(Date.now(), mockMtime(path) + 1);
      mockExtraFiles.set(newPath, {
        content: seed?.content ?? "",
        kind: seed?.kind,
        createdAt: mtime,
      });
      mockMtimes.set(newPath, mtime);
    }
  }
  rekeyOverlay(mockExtraFiles, path, newPath);
  rekeyOverlay(mockEdits, path, newPath);
  rekeyOverlay(mockMtimes, path, newPath);
  rekeyOverlaySet(mockExtraDirs, path, newPath);
  // A Trash record stored under the old path follows the move.
  const movedRemoved = Array.from(mockRemoved).filter(
    (removed) => removed === path || removed.startsWith(path + "/"),
  );
  for (const removed of movedRemoved) {
    mockRemoved.delete(removed);
    mockRemoved.add(newPath + removed.slice(path.length));
  }
  persistMockFileOps();
  return mockNodeResponse(newPath, kind);
}

/**
 * Browser-mock fs_copy: deep-copies a fixture/overlay entry into a folder.
 *
 * Mirrors the Rust command: destination is a folder, the copy keeps the source
 * name unless `name` overrides it, existing targets / workspace roots / .git /
 * self-descendants / scope escapes are refused, and nested .git metadata is
 * skipped. The whole tree (including files created earlier in this session) is
 * materialised in the overlay so the tree, filter index and search agree.
 */
function mockCopy(source: string, destination: string, name?: string | null): FileNode {
  if (!workspaceForPath(source)) throw new Error("This file is outside the opened workspaces");
  const kind = mockNodeKind(source);
  if (!kind) throw new Error("无法访问该文件或文件夹");
  const sourceRoot = mockRootOf(source);
  if (source === sourceRoot) throw new Error("不能复制工作区根目录");
  if (hasGitComponent(source)) throw new Error("不能复制 .git 中的内容");
  if (!destination.startsWith("/")) throw new Error("目标路径必须是绝对路径");
  const destinationDir = destination.replace(/\/+$/, "");
  if (mockNodeKind(destinationDir) !== "dir") throw new Error("目标文件夹不存在");
  if (!workspaceForPath(destinationDir)) throw new Error("This file is outside the opened workspaces");
  if (hasGitComponent(destinationDir)) throw new Error("不能修改 .git 中的内容");
  const targetName = (name ?? "").trim() || nameOf(source);
  if (!mockValidEntryName(targetName)) throw new Error("名称不能为空，也不能是 . 或 ..");
  const target = destinationDir + "/" + targetName;
  if (mockNodeKind(target) !== null) throw new Error("目标位置已存在同名文件或文件夹");
  if (kind === "dir" && (target === source || target.startsWith(source + "/"))) {
    throw new Error("不能把文件夹复制到它自身内部");
  }

  const { files, dirs } = mockInventory(sourceRoot);
  const createdAt = Math.max(Date.now(), mockMtime(source) + 1);
  const insideSource = (path: string) => path === source || path.startsWith(source + "/");
  const copiedPath = (path: string) => target + path.slice(source.length);
  if (kind === "dir") {
    mockExtraDirs.add(target);
    for (const dir of dirs) {
      if (!insideSource(dir) || dir === source) continue;
      // Never clone nested Git metadata.
      if (hasGitComponent(dir.slice(source.length))) continue;
      mockExtraDirs.add(copiedPath(dir));
    }
    for (const file of files.values()) {
      if (!insideSource(file.abs)) continue;
      if (hasGitComponent(file.abs.slice(source.length))) continue;
      mockExtraFiles.set(copiedPath(file.abs), {
        content: file.content ?? "",
        kind: file.kind,
        createdAt,
      });
      mockMtimes.set(copiedPath(file.abs), createdAt);
    }
  } else {
    const file = files.get(source);
    if (!file) throw new Error("无法访问该文件或文件夹");
    mockExtraFiles.set(target, { content: file.content ?? "", kind: file.kind, createdAt });
  }
  mockMtimes.set(target, createdAt);
  persistMockFileOps();
  return mockNodeResponse(target, kind);
}

function mockTrash(path: string): void {
  if (!workspaceForPath(path)) throw new Error("This file is outside the opened workspaces");
  const kind = mockNodeKind(path);
  if (!kind) throw new Error("无法访问该文件或文件夹");
  const root = workspaceForPath(path)?.path ?? mockRootOf(path);
  if (path === root) throw new Error("不能删除工作区根目录");
  if (hasGitComponent(path)) throw new Error("不能删除 .git 中的内容");
  mockRemoved.add(path);
  persistMockFileOps();
}

/* ------------------------------------------------------------------ */
/* System pasteboard + Finder drops (os_clipboard_*)                   */
/* ------------------------------------------------------------------ */

/** One external entry the e2e suites put on the mock pasteboard / drop. */
interface MockExternalEntry {
  path: string;
  kind?: "file" | "dir";
  /** File content (files) — defaults to "". */
  content?: string;
  /** Folder children: relative path -> content ("a/b.txt"); a trailing "/" is a folder. */
  entries?: Record<string, string>;
}

interface MockPasteboard {
  changeCount: number;
  files: MockExternalEntry[];
  image?: boolean;
  text?: string | null;
}

type MockClipboardWindow = Window & {
  __lumeMockPasteboard?: MockPasteboard;
  __lumeMockDropFiles?: MockExternalEntry[];
};

function mockPasteboard(): MockPasteboard {
  const win = window as MockClipboardWindow;
  win.__lumeMockPasteboard ??= { changeCount: 1, files: [] };
  return win.__lumeMockPasteboard;
}

function mockOsClipboardRead() {
  const board = mockPasteboard();
  const files = board.files.map((entry) => ({
    path: entry.path,
    name: nameOf(entry.path),
    kind: entry.kind ?? (entry.entries ? "dir" : mockNodeKind(entry.path) ?? "file"),
  }));
  return {
    changeCount: board.changeCount,
    files,
    image: files.length === 0 && Boolean(board.image),
    text: files.length === 0 ? (board.text ?? null) : null,
  };
}

function mockOsClipboardPeek() {
  const board = mockPasteboard();
  const files = board.files.length > 0;
  return { changeCount: board.changeCount, files, image: !files && Boolean(board.image) };
}

function mockImportTarget(destination: string, name: string): string {
  const dir = destination.replace(/\/+$/, "");
  if (mockNodeKind(dir) !== "dir") throw new Error("目标文件夹不存在");
  if (!workspaceForPath(dir)) throw new Error("This file is outside the opened workspaces");
  if (hasGitComponent(dir)) throw new Error("不能修改 .git 中的内容");
  if (!mockValidEntryName(name)) throw new Error("名称不能为空，也不能是 . 或 ..");
  const target = dir + "/" + name;
  if (mockNodeKind(target) !== null) throw new Error("目标位置已存在同名文件或文件夹");
  return target;
}

function mockOsCopyFile(source: string, destination: string, name?: string | null): FileNode {
  const win = window as MockClipboardWindow;
  const granted = [...mockPasteboard().files, ...(win.__lumeMockDropFiles ?? [])];
  const entry = granted.find((item) => item.path === source);
  if (!entry) throw new Error("该文件已不在系统剪贴板或拖放内容中");
  if (hasGitComponent(source)) throw new Error("不能复制 .git 中的内容");
  // An entry Lume itself put on the pasteboard lives in a workspace fixture.
  if (!entry.entries && entry.content === undefined && workspaceForPath(source)) {
    return mockCopy(source, destination, name);
  }
  const target = mockImportTarget(destination, (name ?? "").trim() || nameOf(source));
  const createdAt = Date.now();
  const isDir = (entry.kind ?? (entry.entries ? "dir" : "file")) === "dir";
  if (isDir) {
    mockExtraDirs.add(target);
    for (const [rel, content] of Object.entries(entry.entries ?? {})) {
      if (hasGitComponent(rel)) continue;
      const parts = rel.replace(/\/+$/, "").split("/");
      for (let i = 1; i < parts.length; i += 1) mockExtraDirs.add(target + "/" + parts.slice(0, i).join("/"));
      if (rel.endsWith("/")) mockExtraDirs.add(target + "/" + parts.join("/"));
      else mockExtraFiles.set(target + "/" + rel, { content, createdAt });
    }
  } else {
    mockExtraFiles.set(target, { content: entry.content ?? "", createdAt });
  }
  mockMtimes.set(target, createdAt);
  persistMockFileOps();
  return mockNodeResponse(target, isDir ? "dir" : "file");
}

function mockOsSaveImage(destination: string, name: string): FileNode {
  if (!mockPasteboard().image) throw new Error("系统剪贴板中没有图片");
  if (!name.toLowerCase().endsWith(".png")) throw new Error("图片文件名必须以 .png 结尾");
  const target = mockImportTarget(destination, name.trim());
  mockExtraFiles.set(target, { content: "", kind: "image", createdAt: Date.now() });
  persistMockFileOps();
  return mockNodeResponse(target, "file");
}

/**
 * Finder drop description: e2e entries in __lumeMockDropFiles, else fixture
 * paths (a drop of a workspace file or folder). Unknown paths are left out.
 */
function mockDropDescribe(paths: string[]) {
  const dropped = (window as MockClipboardWindow).__lumeMockDropFiles ?? [];
  const out: { path: string; name: string; kind: "file" | "dir" }[] = [];
  for (const path of paths) {
    const entry = dropped.find((item) => item.path === path);
    const kind = entry ? (entry.kind ?? (entry.entries ? "dir" : "file")) : workspaceForPath(path) ? mockNodeKind(path) : null;
    if (kind) out.push({ path, name: nameOf(path), kind });
  }
  return out;
}

/**
 * System open requests (Finder "Open With", `open -a`, the lume command).
 * Cold launch: e2e seeds `window.__lumeMockOpenQueue` in an init script, and
 * `open_requests_ready` hands it over like the Rust queue. Running app:
 * `window.__lumeMockSystemOpen(paths)` queues until ready, then emits.
 * Paths resolve like a drop: entries in __lumeMockDropFiles or fixture paths.
 */
let mockOpenReady = false;

function mockOpenRequestsReady(): { paths: string[] } {
  const win = window as Window;
  mockOpenReady = true;
  const paths = win.__lumeMockOpenQueue ?? [];
  win.__lumeMockOpenQueue = [];
  return { paths: [...paths] };
}

function exposeMockSystemOpen() {
  if (typeof window === "undefined") return;
  window.__lumeMockSystemOpen = (paths: string[]) => {
    if (!mockOpenReady) {
      const queue = (window.__lumeMockOpenQueue ??= []);
      for (const path of paths) if (!queue.includes(path)) queue.push(path);
      return "queued";
    }
    window.dispatchEvent(new CustomEvent("lume:open-request", { detail: { paths: [...paths] } }));
    return "delivered";
  };
}
exposeMockSystemOpen();

declare global {
  interface Window {
    /** e2e: paths queued by a cold-launch open request (before the renderer is ready). */
    __lumeMockOpenQueue?: string[];
    /** e2e: simulate Finder "Open With" / `open -a` while the app runs. */
    __lumeMockSystemOpen?: (paths: string[]) => "queued" | "delivered";
  }
}

/** Content of a dropped outside file (read-only outside tab in the mock). */
export function mockDroppedFileContent(path: string): string | null {
  if (typeof window === "undefined") return null;
  const entry = ((window as MockClipboardWindow).__lumeMockDropFiles ?? []).find((item) => item.path === path);
  return entry && !entry.entries && entry.kind !== "dir" ? (entry.content ?? "") : null;
}

/** Lume's Copy writes file URLs: the mock pasteboard then lists those paths. */
function mockOsWriteFiles(paths: string[]): number {
  for (const path of paths) {
    if (!workspaceForPath(path)) throw new Error("This file is outside the opened workspaces");
  }
  const board = mockPasteboard();
  board.changeCount += 1;
  board.files = paths.map((path) => ({ path, kind: mockNodeKind(path) ?? "file" }));
  board.image = false;
  board.text = null;
  return board.changeCount;
}

function tabIdForTarget(target: TabTarget): string {
  if (target.kind === "file") return "file:" + target.path;
  if (target.kind === "commit") return "commit:" + target.commitId;
  if (target.kind === "file-diff") {
    return "file-diff:" + target.left.path + "\u0000" + target.right.path;
  }
  if (target.kind === "file-rev") return "file-rev:" + target.rev + ":" + target.rootPath + "/" + target.relPath;
  if (target.kind === "git-range") return rangeTabId(target);
  if (target.kind === "git-story") return "git-story:" + target.rootPath;
  return "diff:" + (target.commitId ?? "wt") + ":" + target.path;
}

function mockTabs(): { workspaceId: string; target: TabTarget }[] {
  const tab = (target: TabTarget) => ({ workspaceId: ATLAS, target });
  switch (scene) {
    case "multiroot": {
      // Two roots, one tab set: the scene exists to exercise the unified tabs
      // and the per-root tree sections.
      const groupTab = (target: TabTarget) => ({ workspaceId: MOCK_GROUP_ID, target });
      return [
        groupTab({ kind: "file", path: ATLAS + "/README.md", relPath: "README.md" }),
        groupTab({ kind: "file", path: "/Users/demo/research/docs/plan.md", relPath: "docs/plan.md" }),
      ];
    }
    case "welcome":
      return [];
    case "diff":
      return [
        tab({ kind: "git-diff", path: ATLAS + "/README.md", relPath: "README.md", status: "modified" }),
        tab({ kind: "file", path: ATLAS + "/docs/architecture.md", relPath: "docs/architecture.md" }),
      ];
    case "commit":
      return [
        tab({ kind: "commit", commitId: "9f2c1a7d3b2e4f6a8c0d1e2f3a4b5c6d7e8f9a0b" }),
        tab({ kind: "file", path: ATLAS + "/README.md", relPath: "README.md" }),
      ];
    case "compare":
      // Ready-made two-file comparison for screenshots and navigation checks.
      return [
        tab({
          kind: "file-diff",
          workspaceId: ATLAS,
          left: {
            path: ATLAS + "/examples/compare-left.txt",
            relPath: "examples/compare-left.txt",
            name: "compare-left.txt",
          },
          right: {
            path: ATLAS + "/examples/compare-right.txt",
            relPath: "examples/compare-right.txt",
            name: "compare-right.txt",
          },
        }),
      ];
    case "code":
      return [tab({ kind: "file", path: ATLAS + "/src/main.rs", relPath: "src/main.rs" })];
    case "notebook":
      return [tab({ kind: "file", path: ATLAS + "/examples/demo.ipynb", relPath: "examples/demo.ipynb" })];
    case "patch":
      return [tab({ kind: "file", path: ATLAS + "/patches/fix-session.patch", relPath: "patches/fix-session.patch" })];
    case "html":
      return [tab({ kind: "file", path: ATLAS + "/playground/preview.html", relPath: "playground/preview.html" })];
    case "pdf":
      return [tab({ kind: "file", path: ATLAS + "/documents/lume-overview.pdf", relPath: "documents/lume-overview.pdf" })];
    case "docx":
      return [tab({ kind: "file", path: ATLAS + "/documents/spec.docx", relPath: "documents/spec.docx" })];
    case "pptx":
      return [tab({ kind: "file", path: ATLAS + "/documents/deck.pptx", relPath: "documents/deck.pptx" })];
    case "xlsx":
      return [tab({ kind: "file", path: ATLAS + "/documents/budget.xlsx", relPath: "documents/budget.xlsx" })];
    case "zip":
      return [tab({ kind: "file", path: ATLAS + "/archives/bundle.zip", relPath: "archives/bundle.zip" })];
    case "video":
      return [tab({ kind: "file", path: ATLAS + "/media/agent-demo.mp4", relPath: "media/agent-demo.mp4" })];
    case "audio":
      return [tab({ kind: "file", path: ATLAS + "/media/ambient.mp3", relPath: "media/ambient.mp3" })];
    case "search":
      return [tab({ kind: "file", path: ATLAS + "/docs/product-notes.md", relPath: "docs/product-notes.md" })];
    default:
      return [tab({ kind: "file", path: ATLAS + "/README.md", relPath: "README.md" })];
  }
}

function mockSession() {
  const tabs = mockTabs();
  const multiRoot = scene === "multiroot";
  return {
    activeWorkspaceId: scene === "welcome" ? null : multiRoot ? MOCK_GROUP_ID : ATLAS,
    tabs,
    activeTabByWorkspace: tabs.length
      ? { [tabs[0].workspaceId]: tabIdForTarget(tabs[0].target) }
      : {},
    expanded: multiRoot
      ? {
          [MOCK_GROUP_ID + "\u0000" + ATLAS]: ["docs", "src", "assets", "documents"],
          [MOCK_GROUP_ID + "\u0000/Users/demo/research"]: ["docs", "src"],
          [MOCK_GROUP_ID + "\u0000" + NOTES]: [],
        }
      : { [ATLAS]: ["docs", "src", "assets", "docs/guide", "documents", "archives", "media"] },
    reading: {},
    sidebarView: multiRoot
      ? "files"
      : scene === "search"
        ? "search"
        : scene === "diff" || scene === "commit"
          ? "git"
          : "files",
    sidebarOpen: true,
    outlineOpen: true,
  };
}

function isIgnoredName(name: string, ignore: string[]): boolean {
  return ignore.some((pattern) => pattern === name);
}

function buildChildren(workspacePath: string, relPath: string, ignore: string[], showIgnored: boolean): FileNode[] {
  const root = workspacePath.replace(/\/+$/, "");
  const { files, dirs } = mockInventory(root);
  const prefix = relPath ? relPath.replace(/\/+$/, "") + "/" : "";
  const directories = new Set<string>();
  const nodes: FileNode[] = [];
  for (const file of files.values()) {
    if (!file.rel.startsWith(prefix)) continue;
    const rest = file.rel.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      directories.add(rest.slice(0, slash));
      continue;
    }
    if (!showIgnored && isIgnoredName(rest, ignore)) continue;
    nodes.push({
      name: rest,
      path: file.abs,
      relPath: prefix + rest,
      kind: "file",
      size: file.kind === "image" ? 245_760 : new TextEncoder().encode(file.content ?? "").length,
      isSymlink: false,
      hidden: rest.startsWith("."),
    });
  }
  // Explicitly created folders are not implied by any file.
  for (const dir of dirs) {
    if (dir === root) continue;
    const rel = dir.startsWith(root + "/") ? dir.slice(root.length + 1) : null;
    if (!rel || !rel.startsWith(prefix)) continue;
    const rest = rel.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash >= 0) continue;
    directories.add(rest);
  }
  for (const dir of directories) {
    if (!showIgnored && isIgnoredName(dir, ignore)) continue;
    nodes.push({
      name: dir,
      path: root + "/" + prefix + dir,
      relPath: prefix + dir,
      kind: "dir",
      size: 0,
      isSymlink: false,
      hidden: dir.startsWith("."),
    });
  }
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  return nodes;
}

interface MockGitEntry {
  rel: string;
  status: GitStatusEntry["status"];
  staged: boolean;
}

/**
 * Seed for the in-memory working tree: staged, unstaged and untracked files
 * spread across nested folders so tree grouping and folder actions have
 * something real to render.
 */
const INITIAL_ATLAS_STATUSES: MockGitEntry[] = [
  { rel: "README.md", status: "modified", staged: false },
  { rel: "docs/architecture.md", status: "modified", staged: true },
  { rel: "docs/product-notes.md", status: "untracked", staged: false },
  { rel: "docs/guide/keyboard.md", status: "untracked", staged: false },
  { rel: "src/app/state.ts", status: "added", staged: true },
  { rel: "src/app/session.ts", status: "modified", staged: false },
  { rel: "src/components/Button.tsx", status: "modified", staged: false },
  { rel: "src/components/icons/moon.tsx", status: "untracked", staged: false },
  { rel: "assets/lume-cover.png", status: "untracked", staged: false },
];

const INITIAL_RESEARCH_STATUSES: MockGitEntry[] = [
  { rel: "docs/plan.md", status: "modified", staged: false },
  { rel: "docs/findings.md", status: "untracked", staged: false },
  { rel: "README.md", status: "modified", staged: true },
];

/**
 * Mutable working-tree state, one list per workspace root. Browser e2e drives
 * stage / unstage / discard / commit against this and the panel re-reads it.
 */
const mockGitStatuses: Record<string, MockGitEntry[]> = {};

function gitRootKey(workspacePath: string): string {
  return workspacePath.replace(/\/+$/, "");
}

function mockStatusList(workspacePath: string): MockGitEntry[] {
  const root = gitRootKey(workspacePath);
  if (!mockGitStatuses[root]) {
    // Linked worktrees in the worktree scene are fresh checkouts: atlas-main
    // starts clean (so a branch can be checked out there), while atlas-experiment
    // carries one change so the worktree row's dirty dot has both states to show.
    // The main atlas tree keeps its changes fixtures.
    const linkedWorktree =
      scene === "worktrees" && MOCK_WORKTREE_FIXTURES.some((worktree) => worktree.path === root && !worktree.isMain);
    const seed = linkedWorktree
      ? root === "/Users/demo/atlas-experiment"
        ? [{ rel: "docs/product-notes.md", status: "modified", staged: false } satisfies MockGitEntry]
        : []
      : root === "/Users/demo/research"
        ? INITIAL_RESEARCH_STATUSES
        : [...INITIAL_ATLAS_STATUSES, ...benchGitStatuses(params.get("benchgit"))];
    mockGitStatuses[root] = seed.map((entry) => ({ ...entry }));
  }
  return mockGitStatuses[root];
}

function sortGitEntries(list: MockGitEntry[]): void {
  list.sort((a, b) => {
    const byPath = a.rel.toLowerCase().localeCompare(b.rel.toLowerCase());
    if (byPath !== 0) return byPath;
    if (a.staged === b.staged) return 0;
    return a.staged ? 1 : -1;
  });
}

function mockCommitId(): string {
  let id = "";
  while (id.length < 40) {
    id += Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, "0");
  }
  return id.slice(0, 40);
}

function normalizeMockRel(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function relMatches(entryRel: string, requested: string): boolean {
  return entryRel === requested || entryRel.startsWith(requested + "/");
}

function mockStagePaths(workspacePath: string, paths: unknown): number {
  const list = mockStatusList(workspacePath);
  let touched = 0;
  for (const raw of Array.isArray(paths) ? paths : []) {
    const rel = normalizeMockRel(raw);
    if (!rel) continue;
    const matches = list.filter((entry) => !entry.staged && relMatches(entry.rel, rel));
    for (const match of matches) {
      const index = list.indexOf(match);
      if (index >= 0) list.splice(index, 1);
      // Staging a conflicted file marks it resolved, as git add does.
      const stagedStatus: GitStatusEntry["status"] =
        match.status === "untracked" ? "added" : match.status === "conflicted" ? "modified" : match.status;
      if (!list.some((entry) => entry.rel === match.rel && entry.staged)) {
        list.push({ rel: match.rel, status: stagedStatus, staged: true });
      }
      touched += 1;
    }
  }
  sortGitEntries(list);
  return touched;
}

function mockUnstagePaths(workspacePath: string, paths: unknown): number {
  const list = mockStatusList(workspacePath);
  let touched = 0;
  for (const raw of Array.isArray(paths) ? paths : []) {
    const rel = normalizeMockRel(raw);
    if (!rel) continue;
    const matches = list.filter((entry) => entry.staged && relMatches(entry.rel, rel));
    for (const match of matches) {
      const index = list.indexOf(match);
      if (index >= 0) list.splice(index, 1);
      const unstagedStatus: GitStatusEntry["status"] =
        match.status === "added" ? "untracked" : match.status;
      if (!list.some((entry) => entry.rel === match.rel && !entry.staged)) {
        list.push({ rel: match.rel, status: unstagedStatus, staged: false });
      }
      touched += 1;
    }
  }
  sortGitEntries(list);
  return touched;
}

function mockDiscardPaths(workspacePath: string, paths: unknown, includeUntracked: boolean): number {
  const list = mockStatusList(workspacePath);
  // e2e seam: the next untracked discard fails like a refused Trash move.
  const seam = globalThis as { __lumeMockTrashFail?: boolean };
  if (includeUntracked && seam.__lumeMockTrashFail) {
    seam.__lumeMockTrashFail = false;
    throw new Error("GIT_TRASH: Cannot move to the Trash (mock)");
  }
  let touched = 0;
  for (const raw of Array.isArray(paths) ? paths : []) {
    const rel = normalizeMockRel(raw);
    if (!rel) continue;
    const matches = list.filter((entry) => !entry.staged && relMatches(entry.rel, rel));
    for (const match of matches) {
      if (match.status === "untracked" && !includeUntracked) continue;
      const index = list.indexOf(match);
      if (index >= 0) list.splice(index, 1);
      touched += 1;
    }
  }
  sortGitEntries(list);
  return touched;
}

/** What the blame mock (./blame.ts) reads from this mock's files and status. */
const blameContext: MockBlameContext = {
  isGit: (root) => Boolean(workspaceForPath(root)?.isGit),
  status: (root, rel) => {
    const entries = mockStatusList(root).filter((entry) => entry.rel === rel);
    return entries.find((entry) => !entry.staged)?.status ?? entries[0]?.status ?? null;
  },
  saved: (root, rel) => {
    const file = mockEffectiveFiles(root).find((entry) => entry.rel === rel);
    if (!file) return undefined;
    return file.kind || typeof file.content !== "string" ? null : file.content;
  },
  original: (root, rel) => {
    // Added in the index: HEAD has no such file.
    if (mockStatusList(root).some((entry) => entry.rel === rel && entry.status === "added")) return undefined;
    if (root === ATLAS && rel === "README.md") return MOCK_README_ORIGINAL;
    const file = listForRoot(root).find((entry) => entry.path === rel);
    if (!file) return undefined;
    return file.kind || typeof file.content !== "string" ? null : file.content;
  },
};

function blameDelay<T>(value: T, ms: number): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

const mockCommits: GitCommit[] = [
  {
    id: "9f2c1a7d3b2e4f6a8c0d1e2f3a4b5c6d7e8f9a0b",
    shortId: "9f2c1a7",
    summary: "feat: add reading position memory and outline panel",
    body: "Restores the last scroll position per document. Adds an outline panel that follows the active markdown tab.\n\nRefs: LUME-42",
    author: "Mira Chen",
    email: "mira@lume.local",
    time: Date.now() - 1000 * 60 * 90,
    parents: ["c3b81d9f2a6e4c0b7d5e8f1a9b3c6d0e2f4a7b9c"],
    refs: [
      { name: "feat/lume-v1", kind: "branch", isHead: true },
    ],
    // Two commits ahead of origin/feat/lume-v1 in the mock git_info.
    localOnly: true,
  },
  {
    id: "c3b81d9f2a6e4c0b7d5e8f1a9b3c6d0e2f4a7b9c",
    shortId: "c3b81d9",
    summary: "fix: keep diff view scoped to the active workspace",
    body: "Git status now walks from the workspace root instead of the repository root, so nested workspaces show the right changes.",
    author: "Ilya Novak",
    email: "ilya@lume.local",
    time: Date.now() - 1000 * 60 * 60 * 5,
    parents: ["7d4e2b8a1c9f3e6b0a2d5c8f4e7b1a3d6c9f0e2b"],
    refs: [],
    localOnly: true,
  },
  {
    id: "7d4e2b8a1c9f3e6b0a2d5c8f4e7b1a3d6c9f0e2b",
    shortId: "7d4e2b8",
    summary: "perf: stream large files and cap search results",
    body: "Files above 2 MB are read as a 512 KB preview. Search stops at 500 hits and reports truncation.",
    author: "Mira Chen",
    email: "mira@lume.local",
    time: Date.now() - 1000 * 60 * 60 * 26,
    parents: ["1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d"],
    refs: [
      { name: "origin/feat/lume-v1", kind: "remote", isHead: false },
      { name: "v1.2.0", kind: "tag", isHead: false },
    ],
    localOnly: false,
  },
  {
    id: "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d",
    shortId: "1a2b3c4",
    summary: "feat: markdown renderer with mermaid, katex and alerts",
    body: "Renders GFM with footnotes and task lists. Mermaid diagrams are lazily imported and re-rendered on theme changes.",
    author: "Sora Park",
    email: "sora@lume.local",
    time: Date.now() - 1000 * 60 * 60 * 50,
    parents: [],
    refs: [{ name: "v1.0.0", kind: "tag", isHead: false }],
    localOnly: false,
  },
];

/** HEAD per workspace root; commits move it forward for the next git_info. */
const mockHeads: Record<string, string> = {
  "/Users/demo/atlas": mockCommits[0].id,
  "/Users/demo/research": mockCommits[2].id,
};

const DEFAULT_COMMIT_FILES: GitCommitFile[] = [
  { path: "src/app/reading.ts", oldPath: null, status: "added", additions: 64, deletions: 0, binary: false },
  { path: "src/features/viewer/markdown/MarkdownViewer.tsx", oldPath: null, status: "modified", additions: 38, deletions: 12, binary: false },
  { path: "docs/architecture.md", oldPath: null, status: "modified", additions: 7, deletions: 2, binary: false },
  { path: "assets/outline.png", oldPath: null, status: "added", additions: 0, deletions: 0, binary: true },
];

/** `?benchcommit=N` swaps in an N-file commit for tree screenshots/benchmarks. */
const COMMIT_FILES: GitCommitFile[] = benchCommitFiles(params.get("benchcommit")) ?? DEFAULT_COMMIT_FILES;

function mockHeadCommit(root: string): GitCommit {
  return mockCommits.find((commit) => commit.id === mockHeads[root]) ?? mockCommits[0];
}

function worktreeDiff(relPath: string): GitDiff {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const workspace = MOCK_WORKSPACES[0];
  const current = findMockFile(workspace.path, relPath);
  // Saved edits (fs_write) show up in the worktree side, as on disk.
  const modified = current ? (mockContentFor(workspace.path, current) ?? "") : "";
  const stats = (original: string, changed: string) =>
    mockLineCounts(original, changed) ?? { additions: 0, deletions: 0 };
  if (relPath === "README.md") {
    return {
      path: workspace.path + "/" + relPath,
      oldPath: null,
      original: MOCK_README_ORIGINAL,
      modified,
      binary: false,
      status: "modified",
      ...stats(MOCK_README_ORIGINAL, modified),
    };
  }
  if (relPath === "docs/architecture.md") {
    return {
      path: workspace.path + "/" + relPath,
      oldPath: null,
      original: MOCK_ARCH_ORIGINAL,
      modified,
      binary: false,
      status: "modified",
      ...stats(MOCK_ARCH_ORIGINAL, modified),
    };
  }
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(relPath)) {
    const svgBefore = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#2a3240"/><circle cx="42" cy="40" r="22" fill="#5da8ff"/></svg>');
    const svgAfter = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#2a3240"/><circle cx="76" cy="40" r="22" fill="#6ee7b7"/></svg>');
    return {
      path: workspace.path + "/" + relPath,
      oldPath: null,
      original: "",
      modified: "",
      binary: true,
      status: "modified",
      additions: 0,
      deletions: 0,
      originalImage: svgBefore,
      modifiedImage: svgAfter,
    };
  }
  const original = "// " + base + "\n// previous revision\n";
  return {
    path: workspace.path + "/" + relPath,
    oldPath: null,
    original,
    modified,
    binary: false,
    status: "modified",
    ...stats(original, modified),
  };
}

function mockStatusLineCounts(entry: MockGitEntry): { additions?: number; deletions?: number } {
  if (entry.status === "conflicted") return {};
  const diff = worktreeDiff(entry.rel);
  if (diff.binary) return {};
  const lines = (text: string) => (text ? text.replace(/\n$/, "").split("\n").length : 0);
  if (entry.status === "untracked" || entry.status === "added") return { additions: lines(diff.modified), deletions: 0 };
  if (entry.status === "deleted") return { additions: 0, deletions: lines(diff.original) };
  return mockLineCounts(diff.original, diff.modified) ?? {};
}

function mockSearch(options: SearchOptions): SearchResult {
  // Search is per root: the renderer fans out for multi-root groups, so the
  // mock must index exactly the requested path (not the fallback atlas root).
  const root = options.workspacePath.replace(/\/+$/, "");
  const files = mockEffectiveFiles(root)
    .filter((file) => typeof file.content === "string" && !file.kind)
    .map((file) => ({ path: file.rel, content: file.content as string }));
  let expression: RegExp;
  try {
    const flags = options.caseSensitive ? "g" : "gi";
    const body = options.regex
      ? options.query
      : options.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expression = new RegExp(options.wholeWord ? "\\b(?:" + body + ")\\b" : body, flags);
  } catch {
    return { hits: [], truncated: false, filesScanned: files.length, cancelled: false };
  }
  if (!options.query.trim()) return { hits: [], truncated: false, filesScanned: 0, cancelled: false };
  const globs = (value?: string | null) => {
    if (!value) return [];
    return value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((pattern) => {
        const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        // Like ripgrep's globs: a pattern without "/" matches the file name at any depth.
        const prefix = pattern.includes("/") ? "^" : "(?:^|/)";
        return new RegExp(prefix + escaped.replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, ".") + "$");
      });
  };
  const includeGlobs = globs(options.include);
  const excludeGlobs = globs(options.exclude);
  const searchFiles = files.filter((file) => {
    if (includeGlobs.length > 0 && !includeGlobs.some((rx) => rx.test(file.path))) return false;
    if (excludeGlobs.some((rx) => rx.test(file.path))) return false;
    return true;
  });
  const hits: SearchHit[] = [];
  const max = options.maxResults ?? 200;
  for (const file of searchFiles) {
    if (hits.length >= max) break;
    const lines = file.content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      expression.lastIndex = 0;
      const match = expression.exec(line);
      if (!match) continue;
      const preview = line.trim().slice(0, 220);
      const offset = Math.max(0, line.indexOf(line.trim()));
      hits.push({
        path: root + "/" + file.path,
        relPath: file.path,
        line: index + 1,
        column: Math.max(1, match.index - offset + 1),
        preview,
        matchStart: Math.max(0, match.index - offset),
        matchEnd: Math.max(0, match.index - offset) + match[0].length,
      });
      if (hits.length >= max) break;
    }
  }
  // searchChannel/searchId are accepted and ignored: mock searches answer
  // synchronously, so there is no running scan to cancel.
  return { hits, truncated: hits.length >= max, filesScanned: searchFiles.length, cancelled: false };
}

/** Native Go xref commands with their empty answers (see goXrefMock). */
const GO_XREF_EMPTY: Record<string, unknown> = {
  go_definition: [],
  go_hover: null,
  go_implementations: [],
  go_references: [],
  go_outline: [],
  go_xref_close: null,
};

/**
 * Go xref stubs. e2e steers them with window.__lumeGoMock[command]: a value,
 * or a function of the invoke args ({ workspacePath, filePath, text, offset })
 * returning the answer. Unsteered commands answer [] / null.
 */
function goXrefMock(command: string, args: Record<string, unknown>): unknown {
  const steer = typeof window === "undefined" ? undefined : window.__lumeGoMock?.[command];
  if (typeof steer === "function") return (steer as (a: Record<string, unknown>) => unknown)(args);
  if (steer !== undefined) return steer;
  return GO_XREF_EMPTY[command];
}

declare global {
  interface Window {
    /** e2e helper: per-command answers for the native Go xref commands. */
    __lumeGoMock?: Record<string, unknown>;
  }
}

/** Native TS/JS navigation answers: the browser preview has no scanner. */
const TS_NAV_EMPTY: Record<string, unknown> = {
  ts_definition: { locations: [], approximate: false },
  ts_hover: null,
  ts_outline: [],
  ts_prime: false,
  ts_release: null,
};

/** Native Java navigation commands with their empty answers (see javaNavMock). */
const JAVA_NAV_EMPTY: Record<string, unknown> = {
  java_definition: { locations: [], approximate: false },
  java_hover: null,
  java_outline: [],
  java_prime: false,
  java_release: null,
};

/**
 * Java navigation stubs. e2e steers them with window.__lumeJavaMock[command]:
 * a value, or a function of the invoke args ({ workspacePath, path, text,
 * offset }) returning the answer. Unsteered commands answer empty.
 */
function javaNavMock(command: string, args: Record<string, unknown>): unknown {
  const steer = typeof window === "undefined" ? undefined : window.__lumeJavaMock?.[command];
  if (typeof steer === "function") return (steer as (a: Record<string, unknown>) => unknown)(args);
  if (steer !== undefined) return steer;
  return structuredClone(JAVA_NAV_EMPTY[command]);
}

declare global {
  interface Window {
    /** e2e helper: per-command answers for the native Java navigation commands. */
    __lumeJavaMock?: Record<string, unknown>;
  }
}

/** Native Python outline; py_definition / py_hover are isTauri-only. */
const PY_NAV_EMPTY: Record<string, unknown> = {
  py_outline: [],
};

/** Python outline stubs, steered with window.__lumePyMock[command]. */
function pyNavMock(command: string, args: Record<string, unknown>): unknown {
  const steer = typeof window === "undefined" ? undefined : window.__lumePyMock?.[command];
  if (typeof steer === "function") return (steer as (a: Record<string, unknown>) => unknown)(args);
  if (steer !== undefined) return steer;
  return structuredClone(PY_NAV_EMPTY[command]);
}

declare global {
  interface Window {
    /** e2e helper: per-command answers for the native Python outline. */
    __lumePyMock?: Record<string, unknown>;
  }
}

// Markdown assets (md_asset_*): images pasted or dropped into the editor land in
// <doc dir>/assets/. Only the file tree is modelled; bytes are not kept.
const mockAssetCreated = new Set<string>();
const mockAssetDirs = new Set<string>();

/** What the native watcher would report for asset writes and Undo removals. */
function mockAssetNotify(kind: "modified" | "deleted", ...paths: string[]): void {
  if (typeof window === "undefined" || paths.length === 0) return;
  const root = workspaceForPath(paths[0])?.path;
  if (!root) return;
  const rels = paths.map((path) => path.slice(root.length + 1)).filter(Boolean);
  window.setTimeout(() => {
    window.dispatchEvent(new CustomEvent("lume:fs-change", { detail: { workspace: root, paths: rels, kind } }));
  }, 60);
}

/**
 * The native watcher reports a save ~250 ms later (debounce). The mock keeps a
 * shorter delay but, like the watcher, always after the fs_write answer.
 * `window.__lumeMockWriteEvents = false` silences it for a test.
 */
const MOCK_WRITE_EVENT_DELAY = 120;

function mockWriteNotify(root: string, path: string): void {
  if (typeof window === "undefined" || window.__lumeMockWriteEvents === false) return;
  const rel = path.slice(root.length + 1);
  if (!rel) return;
  window.setTimeout(() => {
    window.dispatchEvent(
      new CustomEvent("lume:fs-change", { detail: { workspace: root, paths: [rel], kind: "modified" } }),
    );
  }, MOCK_WRITE_EVENT_DELAY);
}

/** fs_stat for the mock filesystem: the mtime fs_read_file reports, UTF-8 size. */
function mockStat(path: string): { path: string; mtime: number; size: number } | null {
  const root = workspaceForPath(path)?.path;
  if (!root) return null;
  const file = mockEffectiveFiles(root).find((entry) => entry.abs === path);
  if (!file || typeof file.content !== "string") return null;
  return { path, mtime: mockMtime(path), size: new TextEncoder().encode(file.content).length };
}

declare global {
  interface Window {
    /** e2e helper: false stops fs_write from dispatching its watcher batch. */
    __lumeMockWriteEvents?: boolean;
  }
}

function mockAssetRelative(fromDir: string, target: string): string {
  const base = fromDir.split("/").filter(Boolean);
  const parts = target.split("/").filter(Boolean);
  let common = 0;
  while (common < base.length && common < parts.length && base[common] === parts[common]) common += 1;
  return [...base.slice(common).map(() => ".."), ...parts.slice(common)].join("/");
}

function mockAssetCreate(docPath: string, name: string) {
  if (!workspaceForPath(docPath)) throw new Error("This file is outside the opened workspaces");
  if (!name || name.includes("/") || name === "." || name === "..") throw new Error("文件名无效");
  const dir = dirNameOf(docPath);
  const assets = dir + "/assets";
  if (mockNodeKind(assets) === null) {
    mockCreate(assets, "dir");
    mockAssetDirs.add(assets);
  }
  const dot = name.lastIndexOf(".");
  for (let attempt = 1; attempt < 10000; attempt += 1) {
    const candidate =
      attempt === 1 ? name : dot > 0 ? `${name.slice(0, dot)}-${attempt}${name.slice(dot)}` : `${name}-${attempt}`;
    const path = assets + "/" + candidate;
    if (mockNodeKind(path) !== null) continue;
    mockCreate(path, "file");
    mockAssetCreated.add(path);
    mockAssetNotify("modified", assets, path);
    return { path, relative: mockAssetRelative(dir, path), created: true };
  }
  throw new Error("没有可用的文件名");
}

function mockAssetImport(docPath: string, sourcePath: string, allowCopy: boolean) {
  if (!workspaceForPath(docPath)) throw new Error("This file is outside the opened workspaces");
  if (workspaceForPath(sourcePath)) {
    return { path: sourcePath, relative: mockAssetRelative(dirNameOf(docPath), sourcePath), created: false };
  }
  if (!allowCopy) throw new Error("LUME_ASSET_NEEDS_COPY");
  return mockAssetCreate(docPath, nameOf(sourcePath));
}

function mockAssetRemove(path: string): void {
  if (!mockAssetCreated.has(path)) throw new Error("只能撤销本次会话创建的文件");
  mockAssetCreated.delete(path);
  if (mockNodeKind(path) !== null) mockTrash(path);
  const dir = dirNameOf(path);
  const left = [...mockAssetCreated].some((other) => dirNameOf(other) === dir);
  if (mockAssetDirs.has(dir) && !left) {
    mockAssetDirs.delete(dir);
    if (mockNodeKind(dir) !== null) mockTrash(dir);
  }
  mockAssetNotify("deleted", dir, path);
}

export async function mockInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const a = (args ?? {}) as Record<string, any>;
  if (command in TS_NAV_EMPTY) return structuredClone(TS_NAV_EMPTY[command]) as T;
  if (command in GO_XREF_EMPTY) return goXrefMock(command, a) as T;
  if (command in JAVA_NAV_EMPTY) return javaNavMock(command, a) as T;
  if (command in PY_NAV_EMPTY) return pyNavMock(command, a) as T;
  switch (command) {
    case "update_check":
      return (await mockUpdateCheck()) as T;
    case "update_download":
      return (await mockUpdateDownload(a)) as T;
    case "update_cancel":
      return mockUpdateCancel() as T;
    case "update_install":
      return (await mockUpdateInstall()) as T;
    case "update_restart":
      return mockUpdateRestart() as T;
    case "update_location":
      return delay(mockUpdateLocation() as T);
    case "state_load": {
      // Honor the scene query for deterministic screenshots, but persist interactive reloads.
      const saved = readSavedState();
      if (saved && !params.has("scene")) {
        return delay(savedWithOverrides(saved) as unknown as T);
      }
      const session = mockSession() as unknown as PersistedState["session"];
      // Unsaved drafts are merged even when a scene pins the rest of the state:
      // that is what lets e2e reload the page and prove crash recovery without
      // giving up deterministic scene fixtures. The store drops records whose
      // tab/workspace/root no longer exists.
      const savedDrafts = saved?.session?.drafts;
      if (Array.isArray(savedDrafts) && savedDrafts.length > 0) {
        session.drafts = savedDrafts;
      }
      // Review marks ride along the same way (the store validates them).
      if (saved?.session?.reviewed) session.reviewed = saved.session.reviewed;
      return delay({
        settings: settingsForScene(),
        // The multiroot scene opens one group (three roots, one tab set) so it
        // can be screenshotted and hydrated without a dialog.
        workspaces: scene === "multiroot" ? [MOCK_MULTIROOT_GROUP] : MOCK_WORKSPACES,
        session,
      } as PersistedState) as unknown as T;
    }
    case "state_save":
      try {
        if (typeof localStorage !== "undefined" && a.state) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(a.state));
        }
      } catch {
        // best effort
      }
      return delay(undefined as unknown as T);
    case "terminal_create":
      return delay({
        id: "mock-terminal",
        shell: "/bin/zsh",
        cwd: ATLAS,
        cols: Number(a.cols ?? 80),
        rows: Number(a.rows ?? 24),
      } as unknown as T);
    case "terminal_write":
    case "terminal_resize":
    case "terminal_close":
      return delay(undefined as unknown as T);
    case "terminal_foreground":
      return delay({ busy: false, name: null } as unknown as T);
    case "workspace_close": {
      const path = String(a.path ?? ATLAS).replace(/\/+$/, "");
      mockSessionWorkspaces.delete(path);
      return delay(undefined as unknown as T);
    }
    case "workspace_open": {
      const path = String(a.path ?? ATLAS).replace(/\/+$/, "");
      // Answer only the native WorkspaceInfo fields: the store spreads this
      // over its stored entry, so extra fields (ignore, addedAt) would
      // overwrite what the desktop app keeps.
      const info = ({ id, name, path, isGit, gitBranch, gitRoot }: Workspace) => ({
        id,
        name,
        path,
        isGit,
        gitBranch: gitBranch ?? null,
        gitRoot: gitRoot ?? null,
      });
      const existing = mockKnownWorkspaces().find((workspace) => workspace.path === path);
      if (existing) return delay(info(existing) as unknown as T);
      const worktree = mockWorktreeWorkspace(path);
      if (worktree) {
        mockSessionWorkspaces.set(path, worktree);
        return delay(info(worktree) as unknown as T);
      }
      const name = path.split("/").filter(Boolean).pop() ?? "workspace";
      // A folder outside the seeded fixtures behaves like a plain, non-git
      // folder: the tree shows the generic mock inventory and Git reports
      // "not a git repository", which is what an arbitrary added root would do.
      const workspace: Workspace = {
        id: path,
        name,
        path,
        isGit: false,
        gitBranch: null,
        gitRoot: null,
        addedAt: Date.now(),
        lastOpenedAt: Date.now(),
        ignore: [],
      };
      mockSessionWorkspaces.set(path, workspace);
      return delay(info(workspace) as unknown as T);
    }
    case "fs_list_dir": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      if (params.get("bench") && workspacePath === ATLAS) return delay(benchListDir(String(params.get("bench")), ATLAS, String(a.relPath ?? ""), (name) => !a.showIgnored && isIgnoredName(name, (a.ignore as string[]) ?? [])) as unknown as T);
      return delay(
        buildChildren(
          workspacePath,
          String(a.relPath ?? ""),
          (a.ignore as string[]) ?? [],
          Boolean(a.showIgnored),
        ) as unknown as T,
      );
    }
    case "fs_read_binary": {
      const path = String(a.path ?? "");
      const name = path.split("/").pop() ?? "";
      const response = await fetch("/demo/" + encodeURIComponent(name));
      if (!response.ok) throw new Error("mock demo asset not found: " + name);
      const buffer = await response.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = "";
      const chunk = 0x8000;
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
      }
      const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
      const mime =
        extension === "pdf" ? "application/pdf"
        : extension === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : extension === "pptx" ? "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        : extension === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : extension === "zip" ? "application/zip"
        : extension === "mp4" ? "video/mp4"
        : extension === "mp3" ? "audio/mpeg"
        : "application/octet-stream";
      return delay({
        path,
        name,
        size: buffer.byteLength,
        mime,
        dataBase64: btoa(binary),
      } as unknown as T);
    }
    case "fs_read_file": {
      const path = String(a.path ?? "");
      const root = workspaceForPath(path)?.path;
      const dropped = root ? null : mockDroppedFileContent(path);
      if (dropped !== null) {
        const slash = path.lastIndexOf("/");
        const result = toFileContent({ path: path.slice(slash + 1), content: dropped }, path.slice(0, slash));
        result.path = path;
        result.size = new TextEncoder().encode(dropped).length;
        result.lines = dropped.split("\n").length;
        return delay(result as unknown as T);
      }
      if (!root) throw new Error("This file is outside the opened workspaces");
      const file = mockEffectiveFiles(root).find((entry) => entry.abs === path);
      if (!file) throw new Error("mock file not found: " + path);
      const result = toFileContent(
        { path: file.rel, content: file.content, kind: file.kind },
        root,
      );
      result.path = file.abs;
      result.mtime = mockMtime(file.abs);
      if (typeof file.content === "string") {
        result.size = new TextEncoder().encode(file.content).length;
        result.lines = file.content.split("\n").length;
      }
      return delay(result as unknown as T);
    }
    case "fs_diff_stats": {
      const left = await mockInvoke<FileContent>("fs_read_file", {
        path: String(a.leftPath ?? ""),
        maxBytes: null,
      });
      const right = await mockInvoke<FileContent>("fs_read_file", {
        path: String(a.rightPath ?? ""),
        maxBytes: null,
      });
      if (
        left.kind !== "text" ||
        right.kind !== "text" ||
        left.truncated ||
        right.truncated ||
        left.content === null ||
        right.content === null
      ) {
        return delay({ additions: 0, deletions: 0 } as unknown as T);
      }
      return delay(
        (mockLineCounts(left.content, right.content) ?? { additions: 0, deletions: 0 }) as unknown as T,
      );
    }
    case "fs_write": {
      const path = String(a.path ?? "");
      const content = String(a.content ?? "");
      const expected = a.expectedMtime === null || a.expectedMtime === undefined ? null : Number(a.expectedMtime);
      if (content.includes("\u0000")) throw new Error("只能保存 UTF-8 文本文件");
      const root = workspaceForPath(path)?.path;
      if (!root) throw new Error("This file is outside the opened workspaces");
      const file = mockEffectiveFiles(root).find((entry) => entry.abs === path);
      if (!file) throw new Error("mock file not found: " + path);
      if (mockWriteTouches.delete(path)) {
        // Pretend an external save landed after the caller's read.
        const bumped = Math.max(Date.now(), mockMtime(path) + 1000);
        const prior = mockEdits.get(path);
        if (prior) mockEdits.set(path, { content: prior.content, mtime: bumped });
        mockMtimes.set(path, bumped);
        persistMockEdits();
      }
      const current = mockMtime(path);
      if (expected !== null && Math.abs(current - expected) > 1) {
        throw new Error("CONFLICT: 文件已在磁盘上被修改，请重新加载后再保存");
      }
      const mtime = Math.max(Date.now(), current + 1);
      mockEdits.set(path, { content, mtime });
      mockMtimes.set(path, mtime);
      persistMockEdits();
      // Like the native watcher: a save is reported back as a change batch.
      mockWriteNotify(root, path);
      return delay({
        path,
        mtime,
        size: new TextEncoder().encode(content).length,
      } as unknown as T);
    }
    case "fs_stat": {
      const paths = Array.isArray(a.paths) ? a.paths.map(String) : [];
      return delay(paths.map((path) => mockStat(path)) as unknown as T);
    }
    case "fs_create": {
      const kind = a.kind === "dir" ? "dir" : "file";
      return delay(mockCreate(String(a.path ?? ""), kind) as unknown as T);
    }
    case "fs_rename":
      return delay(
        mockRename(String(a.path ?? ""), String(a.newPath ?? "")) as unknown as T,
      );
    case "fs_copy":
      return delay(
        mockCopy(
          String(a.source ?? ""),
          String(a.destination ?? ""),
          typeof a.name === "string" ? a.name : null,
        ) as unknown as T,
      );
    case "md_asset_write":
      return delay(mockAssetCreate(String(a.docPath ?? ""), String(a.fileName ?? "")) as unknown as T);
    case "md_asset_import":
      return delay(
        mockAssetImport(String(a.docPath ?? ""), String(a.sourcePath ?? ""), a.allowCopy === true) as unknown as T,
      );
    case "md_asset_pick":
      return delay((typeof window !== "undefined" ? (window.__lumeMockOpen?.file ?? null) : null) as unknown as T);
    case "md_asset_remove":
      mockAssetRemove(String(a.path ?? ""));
      return delay(undefined as unknown as T);
    case "fs_delete_to_trash": {
      mockTrash(String(a.path ?? ""));
      return delay(undefined as unknown as T);
    }
    case "open_requests_ready":
      return delay(mockOpenRequestsReady() as unknown as T);
    case "os_drop_describe":
      return delay(mockDropDescribe(Array.isArray(a.paths) ? a.paths.map(String) : []) as unknown as T);
    case "fs_grant_read_dir":
      return delay(true as unknown as T);
    case "fs_outside_retain":
      (window as Window & { __lumeMockOutsideRetained?: string[] }).__lumeMockOutsideRetained = Array.isArray(a.paths)
        ? a.paths.map(String)
        : [];
      return delay(undefined as unknown as T);
    case "os_clipboard_read":
      return delay(mockOsClipboardRead() as unknown as T);
    case "os_clipboard_peek":
      return delay(mockOsClipboardPeek() as unknown as T);
    case "os_clipboard_change_count":
      return delay(mockPasteboard().changeCount as unknown as T);
    case "os_clipboard_write_files":
      return delay(
        mockOsWriteFiles(Array.isArray(a.paths) ? a.paths.map(String) : []) as unknown as T,
      );
    case "os_clipboard_copy_file":
      return delay(
        mockOsCopyFile(
          String(a.source ?? ""),
          String(a.destination ?? ""),
          typeof a.name === "string" ? a.name : null,
        ) as unknown as T,
      );
    case "os_clipboard_save_image":
      return delay(
        mockOsSaveImage(String(a.destination ?? ""), String(a.name ?? "")) as unknown as T,
      );
    case "fs_file_index": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const root = workspacePath.replace(/\/+$/, "");
      return delay(mockEffectiveFiles(root).map((file) => file.rel) as unknown as T);
    }
    case "search_text": {
      const searchArgs = ((a as { opts?: SearchOptions }).opts ?? a) as SearchOptions;
      return delay(mockSearch(searchArgs) as unknown as T);
    }
    case "git_info": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const workspace = workspaceForPath(workspacePath);
      if (!workspace?.isGit) return delay(null as unknown as T);
      const root = gitRootKey(workspacePath);
      const statuses = mockStatusList(root);
      const branch = mockCurrentBranch(root);
      const current = mockSortedBranches(root).find((entry) => entry.isCurrent);
      const headCommit = mockHeadCommit(root);
      const info: GitInfo = {
        root: workspace.gitRoot ?? workspace.path,
        branch,
        upstream: current?.upstream ?? "origin/" + branch,
        ahead: current?.ahead ?? (workspace.path === "/Users/demo/research" ? 0 : 2),
        behind: current?.behind ?? (workspace.path === "/Users/demo/research" ? 1 : 0),
        dirty: statuses.length > 0,
        head: headCommit.id,
        headShort: headCommit.shortId,
        remote:
          workspace.path === "/Users/demo/research"
            ? "git@github.com:lume-reader/research.git"
            : "git@github.com:lume-reader/atlas.git",
      };
      return delay(info as unknown as T);
    }
    case "git_status": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const workspace = workspaceForPath(workspacePath);
      if (!workspace?.isGit) return delay([] as unknown as T);
      const root = gitRootKey(workspacePath);
      const list = mockStatusList(root);
      // Line counts like Rust: text files only, short lists only. Both sides
      // count HEAD..worktree (the mock index lives in hunks.ts), and only the
      // first root has diff fixtures.
      const counted = list.length <= 300 && root === gitRootKey(MOCK_WORKSPACES[0].path);
      return delay(
        list.map((entry) => ({
          path: root + "/" + entry.rel,
          relPath: entry.rel,
          status: entry.status,
          staged: entry.staged,
          ...(counted ? mockStatusLineCounts(entry) : {}),
        })) as unknown as T,
      );
    }
    case "git_status_and_info": {
      // The native command answers both from one status walk; the mock just
      // joins the two answers above.
      const [info, status] = await Promise.all([
        mockInvoke<GitInfo | null>("git_info", a),
        mockInvoke<GitStatusEntry[]>("git_status", a),
      ]);
      return (info ? { info, status } : null) as unknown as T;
    }
    case "git_head_text": {
      // The HEAD side of the mock worktree diff, under the mock HEAD id.
      const diff = worktreeDiff(String(a.relPath ?? "README.md"));
      const head = mockHeadCommit(gitRootKey(String(a.workspacePath ?? ATLAS))).id;
      const state = diff.binary
        ? "binary"
        : diff.status === "added" || diff.status === "untracked"
          ? "absent"
          : "text";
      return delay({ head, state, text: state === "text" ? diff.original : "" } as unknown as T);
    }
    case "git_stage":
      return delay(mockStagePaths(String(a.workspacePath ?? ATLAS), a.paths) as unknown as T);
    case "git_unstage":
      return delay(mockUnstagePaths(String(a.workspacePath ?? ATLAS), a.paths) as unknown as T);
    case "git_discard":
      return delay(
        mockDiscardPaths(
          String(a.workspacePath ?? ATLAS),
          a.paths,
          Boolean(a.includeUntracked),
        ) as unknown as T,
      );
    case "git_commit": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const message = String(a.message ?? "").trim();
      if (!message) throw new Error("GIT_MESSAGE_EMPTY: A commit message is required");
      const list = mockStatusList(workspacePath);
      const staged = list.filter((entry) => entry.staged);
      if (staged.length === 0) throw new Error("GIT_NOTHING_STAGED: There are no staged changes to commit");
      const parentId = mockCommits[0]?.id;
      const id = mockCommitId();
      const shortId = id.slice(0, 7);
      const lines = message.split("\n");
      const summary = lines[0];
      const branch = mockCurrentBranch(workspacePath);
      // The local branch moves to the new commit; the old HEAD keeps its tags
      // and remote refs (the mock remote is one push behind).
      const previousHead = mockCommits[0];
      if (previousHead) {
        previousHead.refs = (previousHead.refs ?? []).filter(
          (reference) => !(reference.kind === "branch" && reference.isHead),
        );
      }
      mockCommits.unshift({
        id,
        shortId,
        summary,
        body: lines.slice(1).join("\n"),
        author: "Mira Chen",
        email: "mira@lume.local",
        time: Date.now(),
        parents: parentId ? [parentId] : [],
        refs: [{ name: branch, kind: "branch", isHead: true }],
        localOnly: true,
      });
      mockHeads[gitRootKey(workspacePath)] = id;
      for (const entry of staged) {
        const index = list.indexOf(entry);
        if (index >= 0) list.splice(index, 1);
      }
      return delay({ id, shortId, summary } as unknown as T);
    }
    case "git_sync": {
      // The mock has no network: the remote refs are already as fresh as they
      // get, so a sync reports the branch as up to date.
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const workspace = workspaceForPath(workspacePath);
      if (!workspace?.isGit) throw new Error("GIT_SYNC: This folder is not a git repository");
      const root = gitRootKey(workspacePath);
      const branch = mockCurrentBranch(root);
      const headCommit = mockHeadCommit(root);
      const current = mockSortedBranches(root).find((entry) => entry.isCurrent);
      return delay({
        branch,
        upstream: current?.upstream ?? "origin/" + branch,
        updated: false,
        ahead: current?.ahead ?? 0,
        behind: 0,
        head: headCommit.id,
        shortId: headCommit.shortId,
      } as unknown as T);
    }
    case "git_amend": {
      // Replaces the tip instead of adding a commit: parents, author and time
      // stay, which is what git commit --amend does to the commit object.
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const message = String(a.message ?? "").trim();
      if (!message) throw new Error("GIT_MESSAGE_EMPTY: A commit message is required");
      const head = mockCommits[0];
      if (!head) throw new Error("GIT_AMEND: There is no commit to amend");
      const list = mockStatusList(workspacePath);
      const staged = list.filter((entry) => entry.staged);
      const lines = message.split("\n");
      const summary = lines[0];
      const body = lines.slice(1).join("\n").trim();
      if (staged.length === 0 && summary === head.summary && body === (head.body ?? "").trim()) {
        throw new Error("GIT_AMEND: There is nothing to amend");
      }
      const id = mockCommitId();
      const shortId = id.slice(0, 7);
      mockCommits[0] = { ...head, id, shortId, summary, body };
      mockHeads[gitRootKey(workspacePath)] = id;
      for (const entry of staged) {
        const index = list.indexOf(entry);
        if (index >= 0) list.splice(index, 1);
      }
      return delay({ id, shortId, summary } as unknown as T);
    }
    case "git_branches": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const workspace = workspaceForPath(workspacePath);
      if (!workspace?.isGit) {
        return delay({ current: null, branches: [], remoteCount: 0, worktrees: [] } as GitBranches as unknown as T);
      }
      const root = gitRootKey(workspacePath);
      const includeRemote = Boolean(a.includeRemote);
      const all = mockSortedBranches(root);
      const remoteCount = all.filter((branch) => branch.isRemote).length;
      // Mirrors the Rust command: remote rows are only built on demand, while
      // the count is always reported for the lazy "Remote branches (N)" button.
      return delay({
        current: mockCurrentBranch(root),
        branches: includeRemote ? all : all.filter((branch) => !branch.isRemote),
        remoteCount,
        worktrees: mockWorktrees(root),
      } as GitBranches as unknown as T);
    }
    case "git_checkout": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const requested = String(a.branchName ?? "").trim();
      if (!requested) throw new Error("No branch name was given");
      const root = gitRootKey(workspacePath);
      const list = mockBranchList(root);
      const local = list.find((branch) => !branch.isRemote && branch.name === requested);
      const remote = local ? undefined : list.find((branch) => branch.isRemote && branch.name === requested);
      const targetLocal = local?.name ?? (remote ? requested.split("/").slice(1).join("/") : null);
      if (!targetLocal) throw new Error('Branch "' + requested + '" does not exist');
      if (mockCurrentBranch(root) === targetLocal) {
        return delay({ branch: targetLocal } as unknown as T);
      }
      // Mirrors checked_out_elsewhere: a branch checked out in another
      // worktree is refused with the path that holds it.
      const elsewhere = local
        ? mockWorktrees(root).find((worktree) => !worktree.isCurrent && worktree.branch === targetLocal)
        : undefined;
      if (elsewhere) {
        throw new Error(
          'Branch "' + targetLocal + '" is already checked out in another worktree (' + elsewhere.path + ")",
        );
      }
      // Mirrors the Rust rules: only tracked changes block; an untracked file
      // blocks only when the target branch has a file at the same path.
      const statuses = mockStatusList(root);
      if (statuses.some((entry) => entry.status !== "untracked")) {
        throw new Error(
          "DIRTY: Tracked files have uncommitted changes. Commit or stash them before switching branches.",
        );
      }
      const tracked = MOCK_BRANCH_TRACKED_FILES[targetLocal] ?? [];
      const inTheWay = statuses
        .filter((entry) => entry.status === "untracked" && tracked.includes(entry.rel))
        .map((entry) => entry.rel)
        .sort();
      if (inTheWay.length > 0) throw new Error("OVERWRITE: " + inTheWay.join("\n"));
      if (remote && !list.some((branch) => !branch.isRemote && branch.name === targetLocal)) {
        list.push({
          name: targetLocal,
          fullName: "refs/heads/" + targetLocal,
          isRemote: false,
          isCurrent: false,
          upstream: requested,
          ahead: 0,
          behind: 0,
          lastCommitTime: remote.lastCommitTime,
        });
      }
      mockCurrentBranches[root] = targetLocal;
      return delay({ branch: targetLocal } as unknown as T);
    }
    case "git_log":
      return delay(mockCommits.slice(0, Math.max(1, Number(a.limit ?? 100))) as unknown as T);
    case "git_file_history":
      return delay(mockCommits.slice(0, 3) as unknown as T);
    case "git_commit_detail": {
      const id = String(a.commitId ?? mockCommits[0].id);
      const commit = mockCommits.find((item) => item.id === id) ?? mockBlameCommit(id) ?? mockCommits[0];
      const detail: GitCommitDetail = { commit, files: COMMIT_FILES };
      return delay(detail as unknown as T);
    }
    case "git_blame": {
      const root = gitRootKey(String(a.workspacePath ?? ATLAS));
      const range = (a.range ?? null) as { startLine: number; endLine: number } | null;
      const result = mockGitBlame(blameContext, root, String(a.relPath ?? ""), (a.rev ?? null) as string | null, range);
      return blameDelay(result as unknown as T, mockBlameDelay(result.lineCount, result.partial));
    }
    case "git_file_at": {
      const root = gitRootKey(String(a.workspacePath ?? ATLAS));
      return delay(mockGitFileAt(blameContext, root, String(a.relPath ?? ""), String(a.rev ?? "")) as unknown as T);
    }
    case "git_line_before": {
      const root = gitRootKey(String(a.workspacePath ?? ATLAS));
      return delay(
        mockGitLineBefore(blameContext, root, String(a.commit ?? ""), String(a.relPath ?? ""), Number(a.line ?? 1)) as unknown as T,
      );
    }
    case "git_worktree_diff": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const rel = String(a.relPath ?? "README.md");
      const workspace = workspaceForPath(workspacePath) ?? MOCK_WORKSPACES[0];
      return delay(worktreeDiff(rel) as unknown as T);
    }
    case "git_worktree_hunks": {
      const rel = String(a.relPath ?? "README.md");
      const diff = worktreeDiff(rel);
      return delay(mockWorktreeHunks(rel, diff.original, diff.modified) as unknown as T);
    }
    case "git_apply_hunk": {
      const rel = String(a.relPath ?? "README.md");
      const diff = worktreeDiff(rel);
      const next = mockApplyHunk(
        rel,
        diff.original,
        diff.modified,
        {
          side: a.side === "staged" ? "staged" : "unstaged",
          header: String(a.header ?? ""),
          body: String(a.body ?? ""),
        },
        a.op === "unstage" ? "unstage" : a.op === "discard" ? "discard" : "stage",
      );
      if (next !== null) {
        // A discard rewrites the worktree file, like an fs_write.
        const path = MOCK_WORKSPACES[0].path + "/" + rel;
        mockEdits.set(path, { content: next, mtime: Math.max(Date.now(), mockMtime(path) + 1000) });
        persistMockEdits();
      }
      return delay(undefined as unknown as T);
    }
    case "git_diff_range":
    case "git_diff_range_file": {
      const root = gitRootKey(String(a.workspacePath ?? ATLAS));
      const known = (rev: string) =>
        rev === "HEAD" ||
        rev === "orphan/history" ||
        mockBranchList(root).some((branch) => branch.name === rev) ||
        (rev.length >= 7 && mockCommits.some((commit) => commit.id.startsWith(rev)));
      const mode = a.mode === "direct" ? "direct" : "mergeBase";
      const base = String(a.base ?? "");
      const head = String(a.head ?? "");
      if (command === "git_diff_range") {
        return delay(mockGitRange(base, head, mode, known) as unknown as T);
      }
      return delay(mockGitRangeFile(root, base, head, mode, String(a.relPath ?? ""), known) as unknown as T);
    }
    case "git_commit_diff": {
      const rel = String(a.relPath ?? "src/app/reading.ts");
      const workspace = MOCK_WORKSPACES[0];
      const original = "export function saveReadingPosition() {\n  // old implementation\n}\n";
      const modified =
        "export function saveReadingPosition(tabId: string, offset: number) {\n  const store = useAppStore.getState();\n  store.setReading(tabId, offset);\n}\n";
      return delay({
        path: workspace.path + "/" + rel,
        oldPath: null,
        original,
        modified,
        binary: false,
        status: "modified" as const,
        ...(mockLineCounts(original, modified) ?? { additions: 0, deletions: 0 }),
      } as unknown as T);
    }
    default:
      throw new Error("mock: unknown command " + command);
  }
}

export async function mockPickFolder(): Promise<string | null> {
  return ATLAS;
}
