import { GIT_WORKTREE_REV, type GitCommitFile, type GitDiff, type GitRangeDiff, type GitRangeMode } from "@/types";

/**
 * Browser mock of git_diff_range / git_diff_range_file (src-tauri/src/git/range.rs).
 * Any known branch name or commit id resolves; anything else rejects with
 * "GIT_REV: <rev>" like Rust, so e2e can cover a deleted branch. The same rev on
 * both sides compares equal. "orphan/history" has no merge base.
 */

interface MockRangeFile extends GitCommitFile {
  original: string;
  modified: string;
}

const READING_OLD = "export function saveReadingPosition() {\n  // old implementation\n}\n";
const READING_NEW =
  "export function saveReadingPosition(tabId: string, offset: number) {\n" +
  "  const store = useAppStore.getState();\n" +
  "  store.setReading(tabId, offset);\n" +
  "}\n";

const SINCE_FORK: MockRangeFile[] = [
  {
    path: "src/app/reading.ts",
    oldPath: null,
    status: "modified",
    additions: 3,
    deletions: 1,
    binary: false,
    original: READING_OLD,
    modified: READING_NEW,
  },
  {
    path: "docs/compare-notes.md",
    oldPath: null,
    status: "added",
    additions: 4,
    deletions: 0,
    binary: false,
    original: "",
    modified: "# Compare notes\n\nWhat this branch changed.\n\n- reading position per tab\n",
  },
  {
    path: "src/legacy/old-reader.ts",
    oldPath: null,
    status: "deleted",
    additions: 0,
    deletions: 3,
    binary: false,
    original: "// legacy reader\nexport const legacy = true;\nexport default legacy;\n",
    modified: "",
  },
  {
    path: "docs/guide/reading.md",
    oldPath: "docs/guide/old-reading.md",
    status: "renamed",
    additions: 1,
    deletions: 1,
    binary: false,
    original: "# Reading\n\nOld wording.\n",
    modified: "# Reading\n\nNew wording.\n",
  },
];

/** Only "direct" sees what the base branch did after the fork. */
const BASE_ONLY: MockRangeFile = {
  path: "CHANGELOG.md",
  oldPath: null,
  status: "modified",
  additions: 0,
  deletions: 2,
  binary: false,
  original: "# Changelog\n\n## 1.2\n- base branch entry\n",
  modified: "# Changelog\n\n",
};

/** The working tree adds an untracked file. */
const WORKTREE_ONLY: MockRangeFile = {
  path: "scratch/notes.txt",
  oldPath: null,
  status: "added",
  additions: 1,
  deletions: 0,
  binary: false,
  original: "",
  modified: "draft\n",
};

const NO_BASE_REV = "orphan/history";

function mockFiles(base: string, head: string, mode: GitRangeMode): MockRangeFile[] {
  if (base === head) return [];
  const files = [...SINCE_FORK];
  if (mode === "direct") files.push(BASE_ONLY);
  if (head === GIT_WORKTREE_REV) files.push(WORKTREE_ONLY);
  return files;
}

function check(rev: string, known: (rev: string) => boolean): void {
  if (rev === GIT_WORKTREE_REV) return;
  if (!rev.trim() || rev.includes("..") || rev.startsWith("-") || !known(rev)) {
    throw new Error("GIT_REV: " + rev);
  }
}

function end(rev: string): GitRangeDiff["base"] {
  if (rev === GIT_WORKTREE_REV) return { rev, id: "", shortId: "", summary: "", worktree: true };
  const id = /^[0-9a-f]{7,40}$/.test(rev) ? rev.padEnd(40, "0") : "c0ffee" + rev.length.toString(16).padStart(34, "0");
  return { rev, id, shortId: id.slice(0, 7), summary: "Tip of " + rev, worktree: false };
}

export function mockGitRange(
  base: string,
  head: string,
  mode: GitRangeMode,
  known: (rev: string) => boolean,
): GitRangeDiff {
  check(base, known);
  check(head, known);
  if (mode === "mergeBase" && (base === NO_BASE_REV || head === NO_BASE_REV)) {
    throw new Error("GIT_NO_BASE: " + base + " and " + head + " have no common ancestor");
  }
  const files = mockFiles(base, head, mode);
  return {
    base: end(base),
    head: end(head),
    mode,
    mergeBase: mode === "mergeBase" ? "ba5e".padEnd(40, "0") : null,
    ahead: files.length ? 2 : 0,
    behind: files.length ? 1 : 0,
    files: files.map(({ original: _o, modified: _m, ...file }) => file),
    totalFiles: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    truncated: false,
  };
}

export function mockGitRangeFile(
  root: string,
  base: string,
  head: string,
  mode: GitRangeMode,
  relPath: string,
  known: (rev: string) => boolean,
): GitDiff {
  check(base, known);
  check(head, known);
  if (relPath.split("/").some((part) => part === ".." || part.toLowerCase() === ".git") || relPath.startsWith("/")) {
    throw new Error("GIT_PATH: Paths must stay inside the workspace");
  }
  const file = mockFiles(base, head, mode).find((item) => item.path === relPath);
  if (!file) throw new Error("GIT_PATH: " + relPath + " is not part of this comparison");
  return {
    path: root.replace(/\/+$/, "") + "/" + file.path,
    oldPath: file.oldPath,
    original: file.original,
    modified: file.modified,
    binary: false,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
  };
}
