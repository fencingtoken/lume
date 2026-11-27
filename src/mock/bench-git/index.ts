import type { GitCommitFile, GitFileStatus } from "@/types";

/**
 * Opt-in git-status fixture for motion benchmarks: `?benchgit=200` adds that
 * many unstaged changes to the atlas workspace (mock only, never shipped).
 * Paths spread over a few folders so tree mode has nested rows.
 */
export interface BenchGitEntry {
  rel: string;
  status: "modified" | "untracked";
  staged: boolean;
}

const FOLDERS = ["bench/core", "bench/core/parse", "bench/ui", "bench/ui/panels", "bench/docs"];

/**
 * Opt-in commit fixture for the changed-file tree: `?scene=commit&benchcommit=275`
 * turns the mock commit into a 275-file review (screenshots, tree performance).
 * The first folder is shallow because the view selects the first file and
 * expands its ancestors; deeper folders stay at the one-level default.
 */
const COMMIT_FOLDERS = [
  "src/app",
  "src/lib",
  "src/store",
  "src/features/git",
  "src/features/viewer/markdown",
  "src/features/editor/habits",
  "tests/e2e",
  "tests/unit",
  "scripts/dev",
  "docs/guide",
  "docs/reference",
  "assets/icons",
];

const COMMIT_STATUSES: GitFileStatus[] = ["modified", "added", "deleted", "renamed"];

export function benchCommitFiles(raw: string | null): GitCommitFile[] | null {
  if (raw === null) return null;
  const count = Math.max(0, Math.min(5000, Number.parseInt(raw, 10) || 0));
  if (count === 0) return null;
  return Array.from({ length: count }, (_, index) => {
    const folder = COMMIT_FOLDERS[index % COMMIT_FOLDERS.length];
    const status = COMMIT_STATUSES[index % COMMIT_STATUSES.length];
    const extension = index % 5 === 0 ? ".md" : ".ts";
    const name = "file-" + String(index).padStart(3, "0") + extension;
    const path = folder + "/" + name;
    return {
      path,
      oldPath: status === "renamed" ? folder.replace(/\/[^/]+$/, "") + "/legacy-" + name : null,
      status,
      additions: status === "deleted" ? 0 : (index % 43) + 1,
      deletions: status === "added" ? 0 : (index % 17) + 1,
      binary: (index + 1) % 37 === 0,
    };
  });
}

export function benchGitStatuses(raw: string | null): BenchGitEntry[] {
  const count = Math.max(0, Math.min(5000, Number.parseInt(raw ?? "", 10) || 0));
  const entries: BenchGitEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const folder = FOLDERS[index % FOLDERS.length];
    const name = "file-" + String(index).padStart(4, "0") + (index % 3 === 0 ? ".md" : ".ts");
    entries.push({ rel: folder + "/" + name, status: index % 4 === 0 ? "untracked" : "modified", staged: false });
  }
  return entries;
}
