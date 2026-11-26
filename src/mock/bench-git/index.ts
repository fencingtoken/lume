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
