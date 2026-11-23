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
  }
} catch {
  // A broken storage must never break the mock.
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
  };
}
exposeMockTouch();

declare global {
  interface Window {
    /** e2e helper: bump a mock file's mtime to simulate an external save. */
    __lumeMockTouch?: (path: string) => void;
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

const MOCK_DEFAULT_BRANCHES: Record<string, string> = {
  "/Users/demo/atlas": "feat/lume-v1",
  "/Users/demo/research": "notes-v2",
};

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
  window.__lumeMockCleanWorktree = (workspacePath?: string) => {
    if (workspacePath) {
      mockGitStatuses[gitRootKey(workspacePath)] = [];
      return;
    }
    for (const key of Object.keys(mockGitStatuses)) mockGitStatuses[key] = [];
  };
}
exposeMockCleanWorktree();

declare global {
  interface Window {
    /** e2e helper: empty the mock working tree so a branch checkout succeeds. */
    __lumeMockCleanWorktree?: (workspacePath?: string) => void;
  }
}


const params = typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
const scene = params.get("scene") ?? "docs";

function settingsForScene(): AppSettings {
  const theme = params.get("theme");
  const lang = params.get("lang");
  return {
    ...DEFAULT_SETTINGS,
    theme: theme === "paper" || theme === "linen" || theme === "ink" || theme === "slate" ? theme : "system",
    language: lang === "en" ? "en" : "zh",
    ignorePatterns: DEFAULT_SETTINGS.ignorePatterns,
  };
}

function delay<T>(value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), 25));
}

function listForRoot(root: string): MockFile[] {
  if (root === NOTES) return MOCK_NOTES_FILES;
  if (root === "/Users/demo/research") return MOCK_RESEARCH_FILES;
  return MOCK_ATLAS_FILES;
}

function workspaceForPath(path: string): Workspace | undefined {
  return MOCK_WORKSPACES.find((workspace) => path === workspace.path || path.startsWith(workspace.path + "/"));
}

function relForPath(path: string): { root: string; rel: string } {
  const workspace = workspaceForPath(path) ?? MOCK_WORKSPACES[0];
  const rel = path.startsWith(workspace.path + "/") ? path.slice(workspace.path.length + 1) : path;
  return { root: workspace.path, rel };
}

function tabIdForTarget(target: TabTarget): string {
  if (target.kind === "file") return "file:" + target.path;
  if (target.kind === "commit") return "commit:" + target.commitId;
  return "diff:" + (target.commitId ?? "wt") + ":" + target.path;
}

function mockTabs(): { workspaceId: string; target: TabTarget; pinned: boolean }[] {
  const tab = (target: TabTarget) => ({ workspaceId: ATLAS, target, pinned: true });
  switch (scene) {
    case "multiroot": {
      // Two roots, one tab set: the scene exists to exercise the unified tabs
      // and the per-root tree sections.
      const groupTab = (target: TabTarget) => ({ workspaceId: MOCK_GROUP_ID, target, pinned: true });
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
  const files = listForRoot(workspacePath);
  const prefix = relPath ? relPath.replace(/\/+$/, "") + "/" : "";
  const directories = new Set<string>();
  const nodes: FileNode[] = [];
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      directories.add(rest.slice(0, slash));
    } else {
      if (!showIgnored && isIgnoredName(rest, ignore)) continue;
      nodes.push({
        name: rest,
        path: workspacePath + "/" + prefix + rest,
        relPath: prefix + rest,
        kind: "file",
        size: file.kind === "image" ? 245_760 : new TextEncoder().encode(file.content ?? "").length,
        isSymlink: false,
        hidden: rest.startsWith("."),
      });
    }
  }
  for (const dir of directories) {
    if (!showIgnored && isIgnoredName(dir, ignore)) continue;
    nodes.push({
      name: dir,
      path: workspacePath + "/" + prefix + dir,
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
    const seed = root === "/Users/demo/research" ? INITIAL_RESEARCH_STATUSES : INITIAL_ATLAS_STATUSES;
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
      const stagedStatus: GitStatusEntry["status"] =
        match.status === "untracked" ? "added" : match.status;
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

const COMMIT_FILES: GitCommitFile[] = [
  { path: "src/app/reading.ts", oldPath: null, status: "added", additions: 64, deletions: 0, binary: false },
  { path: "src/features/viewer/markdown/MarkdownViewer.tsx", oldPath: null, status: "modified", additions: 38, deletions: 12, binary: false },
  { path: "docs/architecture.md", oldPath: null, status: "modified", additions: 7, deletions: 2, binary: false },
  { path: "assets/outline.png", oldPath: null, status: "added", additions: 0, deletions: 0, binary: true },
];

function worktreeDiff(relPath: string): GitDiff {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  const workspace = MOCK_WORKSPACES[0];
  const current = findMockFile(workspace.path, relPath);
  if (relPath === "README.md") {
    return {
      path: workspace.path + "/" + relPath,
      oldPath: null,
      original: MOCK_README_ORIGINAL,
      modified: current?.content ?? "",
      binary: false,
      status: "modified",
    };
  }
  if (relPath === "docs/architecture.md") {
    return {
      path: workspace.path + "/" + relPath,
      oldPath: null,
      original: MOCK_ARCH_ORIGINAL,
      modified: current?.content ?? "",
      binary: false,
      status: "modified",
    };
  }
  return {
    path: workspace.path + "/" + relPath,
    oldPath: null,
    original: "// " + base + "\n// previous revision\n",
    modified: current?.content ?? "",
    binary: false,
    status: "modified",
  };
}

function mockSearch(options: SearchOptions): SearchResult {
  // Search is per root: the renderer fans out for multi-root groups, so the
  // mock must index exactly the requested path (not the fallback atlas root).
  const root = options.workspacePath.replace(/\/+$/, "");
  const files = listForRoot(root).filter((file) => mockContentFor(root, file) && !file.kind);
  let expression: RegExp;
  try {
    const flags = options.caseSensitive ? "g" : "gi";
    const body = options.regex
      ? options.query
      : options.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expression = new RegExp(options.wholeWord ? "\\b(?:" + body + ")\\b" : body, flags);
  } catch {
    return { hits: [], truncated: false, filesScanned: files.length };
  }
  if (!options.query.trim()) return { hits: [], truncated: false, filesScanned: 0 };
  const globs = (value?: string | null) => {
    if (!value) return [];
    return value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((pattern) => {
        const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        return new RegExp("^" + escaped.replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*").replace(/\?/g, ".") + "$");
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
    const lines = (mockContentFor(root, file) ?? "").split("\n");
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
  return { hits, truncated: hits.length >= max, filesScanned: searchFiles.length };
}

export async function mockInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const a = (args ?? {}) as Record<string, any>;
  switch (command) {
    case "state_load": {
      // Honor the scene query for deterministic screenshots, but persist interactive reloads.
      const saved = readSavedState();
      if (saved && !params.has("scene")) {
        return delay(savedWithOverrides(saved) as unknown as T);
      }
      return delay({
        settings: settingsForScene(),
        // The multiroot scene opens one group (three roots, one tab set) so it
        // can be screenshotted and hydrated without a dialog.
        workspaces: scene === "multiroot" ? [MOCK_MULTIROOT_GROUP] : MOCK_WORKSPACES,
        session: mockSession() as unknown as PersistedState["session"],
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
    case "workspace_close":
      return delay(undefined as unknown as T);
    case "workspace_open": {
      const path = String(a.path ?? ATLAS);
      const existing = MOCK_WORKSPACES.find((workspace) => workspace.path === path);
      if (existing) return delay(existing as unknown as T);
      const name = path.split("/").filter(Boolean).pop() ?? "workspace";
      return delay({
        id: path,
        name,
        path,
        isGit: true,
        gitBranch: "main",
        gitRoot: path,
        addedAt: Date.now(),
        lastOpenedAt: Date.now(),
        ignore: [],
      } as unknown as T);
    }
    case "fs_list_dir": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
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
      const { root, rel } = relForPath(path);
      const file = findMockFile(root, rel);
      if (!file) throw new Error("mock file not found: " + rel);
      const absolute = root + "/" + file.path;
      const edit = mockEdits.get(absolute);
      const result = toFileContent(file, root);
      result.mtime = mockMtime(absolute);
      if (edit) {
        result.content = edit.content;
        result.size = new TextEncoder().encode(edit.content).length;
        result.lines = edit.content.split("\n").length;
      }
      return delay(result as unknown as T);
    }
    case "fs_write": {
      const path = String(a.path ?? "");
      const content = String(a.content ?? "");
      const expected = a.expectedMtime === null || a.expectedMtime === undefined ? null : Number(a.expectedMtime);
      if (content.includes("\u0000")) throw new Error("只能保存 UTF-8 文本文件");
      const { root, rel } = relForPath(path);
      const file = findMockFile(root, rel);
      if (!file) throw new Error("mock file not found: " + rel);
      const absolute = root + "/" + file.path;
      const current = mockMtime(absolute);
      if (expected !== null && Math.abs(current - expected) > 1) {
        throw new Error("CONFLICT: 文件已在磁盘上被修改，请重新加载后再保存");
      }
      const mtime = Math.max(Date.now(), current + 1);
      mockEdits.set(absolute, { content, mtime });
      mockMtimes.set(absolute, mtime);
      persistMockEdits();
      return delay({
        path: absolute,
        mtime,
        size: new TextEncoder().encode(content).length,
      } as unknown as T);
    }
    case "fs_file_index": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      return delay(listForRoot(workspacePath).map((file) => file.path) as unknown as T);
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
      const headCommit =
        mockCommits.find((commit) => commit.id === mockHeads[root]) ?? mockCommits[0];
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
      return delay(
        mockStatusList(root).map((entry) => ({
          path: root + "/" + entry.rel,
          relPath: entry.rel,
          status: entry.status,
          staged: entry.staged,
        })) as unknown as T,
      );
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
      if (!message) throw new Error("A commit message is required");
      const list = mockStatusList(workspacePath);
      const staged = list.filter((entry) => entry.staged);
      if (staged.length === 0) throw new Error("There are no staged changes to commit");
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
    case "git_branches": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const workspace = workspaceForPath(workspacePath);
      if (!workspace?.isGit) {
        return delay({ current: null, branches: [], remoteCount: 0 } as GitBranches as unknown as T);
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
      if (mockStatusList(root).length > 0) {
        throw new Error(
          "DIRTY: The working tree has uncommitted changes. Commit or stash them before switching branches.",
        );
      }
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
      return delay(mockCommits as unknown as T);
    case "git_file_history":
      return delay(mockCommits.slice(0, 3) as unknown as T);
    case "git_commit_detail": {
      const id = String(a.commitId ?? mockCommits[0].id);
      const commit = mockCommits.find((item) => item.id === id) ?? mockCommits[0];
      const detail: GitCommitDetail = { commit, files: COMMIT_FILES };
      return delay(detail as unknown as T);
    }
    case "git_worktree_diff": {
      const workspacePath = String(a.workspacePath ?? ATLAS);
      const rel = String(a.relPath ?? "README.md");
      const workspace = workspaceForPath(workspacePath) ?? MOCK_WORKSPACES[0];
      return delay(worktreeDiff(rel) as unknown as T);
    }
    case "git_commit_diff": {
      const rel = String(a.relPath ?? "src/app/reading.ts");
      const workspace = MOCK_WORKSPACES[0];
      return delay({
        path: workspace.path + "/" + rel,
        oldPath: null,
        original: "export function saveReadingPosition() {\n  // old implementation\n}\n",
        modified: "export function saveReadingPosition(tabId: string, offset: number) {\n  const store = useAppStore.getState();\n  store.setReading(tabId, offset);\n}\n",
        binary: false,
        status: "modified" as const,
      } as unknown as T);
    }
    default:
      throw new Error("mock: unknown command " + command);
  }
}

export async function mockPickFolder(): Promise<string | null> {
  return ATLAS;
}
