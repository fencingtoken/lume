import type { GitCommit, GitCommitFile, Language } from "@/types";
import { api } from "@/lib/ipc";
import { formatDateTime } from "@/lib/format";
import { binaryFilePatch, commitHeader, filePatch, normalizeTime } from "./commitPatch";

/** Short hash shown in menus and toasts (git-style 7 characters). */
export function shortCommitHash(commit: Pick<GitCommit, "id" | "shortId">): string {
  const value = commit.shortId || commit.id;
  return value.slice(0, 7);
}

/** 'Name <email> · date' — the subject of the Copy author/time action. */
export function commitAuthorTime(commit: GitCommit, language: Language): string {
  const when = formatDateTime(normalizeTime(commit.time), language);
  return commit.email ? `${commit.author} <${commit.email}> · ${when}` : `${commit.author} · ${when}`;
}

/** The whole commit message: subject line, a blank line, then the body. */
export function commitMessageText(commit: Pick<GitCommit, "summary" | "body">): string {
  const summary = commit.summary.trim();
  const body = (commit.body ?? "").replace(/^\s*\n/, "").trimEnd();
  return body ? summary + "\n\n" + body : summary;
}

/**
 * Per-file reads run a few at a time: one IPC round trip per file made large
 * commits slow to copy, while unbounded fan-out would flood the backend pool.
 */
const DIFF_READ_CONCURRENCY = 4;

/**
 * Build a standard unified diff for a whole commit. The commit detail API lists
 * the touched files; each file's original/modified contents come from
 * git_commit_diff. Throws when the commit cannot be read or has no textual diff,
 * so callers can surface an error toast. Keeping it here means GitPanel (commit
 * rows) and CommitView (header toolbar) copy the exact same text.
 */
export async function buildCommitPatch(rootPath: string, commitId: string): Promise<string> {
  const detail = await api.gitCommitDetail(rootPath, commitId);
  const commit = detail.commit;
  const files = detail.files;
  const patches: Array<string | null> = new Array(files.length).fill(null);

  const readOne = async (file: GitCommitFile): Promise<string | null> => {
    if (file.binary) return binaryFilePatch(file);
    try {
      const diff = await api.gitCommitDiff(rootPath, commit.id, file.path);
      return filePatch(diff, file) || null;
    } catch {
      return null;
    }
  };

  // Results land in their file slot, so the patch keeps the commit's file order.
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next;
      next += 1;
      patches[index] = await readOne(files[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(DIFF_READ_CONCURRENCY, files.length) }, () => worker()),
  );

  const generated = patches.filter((patch): patch is string => patch !== null);
  if (generated.length === 0) {
    const readable = files.some((file) => !file.binary);
    throw new Error(
      readable ? "The commit diff could not be read" : "The commit only contains binary changes",
    );
  }
  return [commitHeader(detail), ...generated].join("\n\n").replace(/\n+$/, "") + "\n";
}
