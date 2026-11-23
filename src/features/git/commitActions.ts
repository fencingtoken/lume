import type { GitCommit, GitCommitDetail, GitCommitFile, GitDiff, Language } from "@/types";
import { api } from "@/lib/ipc";
import { formatDateTime } from "@/lib/format";

function normalizeTime(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
}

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

// ---------------------------------------------------------------------------
// Unified diff generation
//
// The read-only git backend exposes per-file contents (original/modified) but
// no pre-rendered patch command. Copying "the unified diff" therefore builds a
// standard patch locally from those contents: a line diff -> hunks -> headers.
// Keeping it here means GitPanel (commit rows) and CommitView (header toolbar)
// copy the exact same text.
// ---------------------------------------------------------------------------

interface ChangeBlock {
  /** 1-based first changed line in A, or the insertion point (aEnd < aStart). */
  aStart: number;
  /** 1-based last changed line in A (inclusive); aStart - 1 when empty. */
  aEnd: number;
  bStart: number;
  bEnd: number;
}

const CONTEXT_LINES = 3;
/** LCS cell cap before falling back to a single whole-range block. */
const MAX_LCS_CELLS = 4_000_000;

function splitText(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  // A trailing newline terminates the last line; it does not add a blank one.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lineBlocks(a: string[], b: string[]): ChangeBlock[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const m = endA - start;
  const n = endB - start;
  if (m === 0 && n === 0) return [];
  if (m === 0) {
    return [{ aStart: start + 1, aEnd: start, bStart: start + 1, bEnd: start + n }];
  }
  if (n === 0) {
    return [{ aStart: start + 1, aEnd: start + m, bStart: start + 1, bEnd: start }];
  }
  if (m * n > MAX_LCS_CELLS) {
    return [{ aStart: start + 1, aEnd: endA, bStart: start + 1, bEnd: endB }];
  }

  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);
  for (let i = 1; i <= m; i += 1) {
    const row = i * width;
    const previous = (i - 1) * width;
    const line = a[start + i - 1];
    for (let j = 1; j <= n; j += 1) {
      dp[row + j] =
        line === b[start + j - 1]
          ? dp[previous + j - 1] + 1
          : Math.max(dp[previous + j], dp[row + j - 1]);
    }
  }

  // Walk the LCS table backwards, then reverse into an edit script.
  const ops: Array<"eq" | "del" | "add"> = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[start + i - 1] === b[start + j - 1]) {
      ops.push("eq");
      i -= 1;
      j -= 1;
    } else if (j === 0 || (i > 0 && dp[(i - 1) * width + j] >= dp[i * width + j - 1])) {
      ops.push("del");
      i -= 1;
    } else {
      ops.push("add");
      j -= 1;
    }
  }
  ops.reverse();

  const blocks: ChangeBlock[] = [];
  let current: ChangeBlock | null = null;
  let ai = start;
  let bi = start;
  for (const op of ops) {
    if (op === "eq") {
      if (current) {
        blocks.push(current);
        current = null;
      }
      ai += 1;
      bi += 1;
      continue;
    }
    if (!current) {
      current = { aStart: ai + 1, aEnd: ai, bStart: bi + 1, bEnd: bi };
    }
    if (op === "del") {
      ai += 1;
      current.aEnd = ai;
    } else {
      bi += 1;
      current.bEnd = bi;
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function buildHunks(
  a: string[],
  b: string[],
  blocks: ChangeBlock[],
  aNoNewline: boolean,
  bNoNewline: boolean,
): string[] {
  const hunks: string[] = [];
  const noNewline = "\\ No newline at end of file";
  let index = 0;
  while (index < blocks.length) {
    const group: ChangeBlock[] = [blocks[index]];
    let next = index + 1;
    while (next < blocks.length) {
      const previous = group[group.length - 1];
      const gapA = blocks[next].aStart - previous.aEnd - 1;
      const gapB = blocks[next].bStart - previous.bEnd - 1;
      if (Math.max(gapA, gapB) > CONTEXT_LINES * 2) break;
      group.push(blocks[next]);
      next += 1;
    }

    const first = group[0];
    const last = group[group.length - 1];
    const aFrom = Math.max(1, first.aStart - CONTEXT_LINES);
    const bFrom = Math.max(1, first.bStart - CONTEXT_LINES);
    const aTo = Math.min(a.length, last.aEnd + CONTEXT_LINES);
    const bTo = Math.min(b.length, last.bEnd + CONTEXT_LINES);

    const lines: string[] = [];
    let ai = aFrom;
    for (const block of group) {
      while (ai < block.aStart) {
        lines.push(" " + a[ai - 1]);
        ai += 1;
      }
      for (let k = block.aStart; k <= block.aEnd; k += 1) {
        lines.push("-" + a[k - 1]);
        if (aNoNewline && k === a.length) lines.push(noNewline);
      }
      for (let k = block.bStart; k <= block.bEnd; k += 1) {
        lines.push("+" + b[k - 1]);
        if (bNoNewline && k === b.length) lines.push(noNewline);
      }
      ai = Math.max(ai, block.aEnd + 1);
    }
    while (ai <= aTo) {
      lines.push(" " + a[ai - 1]);
      ai += 1;
    }

    const oldCount = group.reduce((total, block) => total + (block.aEnd - block.aStart + 1), 0)
      + (first.aStart - aFrom)
      + (aTo - last.aEnd);
    const newCount = group.reduce((total, block) => total + (block.bEnd - block.bStart + 1), 0)
      + (first.bStart - bFrom)
      + (bTo - last.bEnd);
    const oldStart = oldCount === 0 ? Math.max(0, aFrom - 1) : aFrom;
    const newStart = newCount === 0 ? Math.max(0, bFrom - 1) : bFrom;
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    hunks.push(...lines);
    index = next;
  }
  return hunks;
}

function filePatch(diff: GitDiff, file: GitCommitFile): string {
  const oldRel = file.oldPath ?? file.path;
  const newRel = file.path;
  const lines: string[] = [`diff --git a/${oldRel} b/${newRel}`];
  if (file.status === "added") lines.push("new file mode 100644");
  if (file.status === "deleted") lines.push("deleted file mode 100644");
  if (file.oldPath && file.oldPath !== file.path) {
    lines.push(`rename from ${file.oldPath}`);
    lines.push(`rename to ${file.path}`);
  }

  if (diff.binary) {
    lines.push(`Binary files a/${oldRel} and b/${newRel} differ`);
    return lines.join("\n");
  }

  // Added/deleted files have no content on one side even if a backend (or the
  // browser mock) echoes the working copy for both; normalise before diffing.
  const aText = file.status === "added" ? "" : diff.original;
  const bText = file.status === "deleted" ? "" : diff.modified;
  const a = splitText(aText);
  const b = splitText(bText);
  const blocks = lineBlocks(a, b);
  if (blocks.length === 0) return "";

  const aNoNewline = aText.length > 0 && !aText.endsWith("\n");
  const bNoNewline = bText.length > 0 && !bText.endsWith("\n");
  let hunks: string[];
  try {
    hunks = buildHunks(a, b, blocks, aNoNewline, bNoNewline);
  } catch {
    return "";
  }

  lines.push(`--- ${file.status === "added" ? "/dev/null" : "a/" + oldRel}`);
  lines.push(`+++ ${file.status === "deleted" ? "/dev/null" : "b/" + newRel}`);
  lines.push(...hunks);
  return lines.join("\n");
}

function commitHeader(detail: GitCommitDetail): string[] {
  const commit = detail.commit;
  const lines = [
    `commit ${commit.id}`,
    `Author: ${commit.author}${commit.email ? " <" + commit.email + ">" : ""}`,
    `Date:   ${new Date(normalizeTime(commit.time)).toISOString()}`,
    "",
  ];
  const message = [commit.summary, ...commit.body.replace(/\r\n?/g, "\n").split("\n")].filter(
    (line, index) => line.length > 0 || index > 0,
  );
  for (const line of message) lines.push("    " + line);
  lines.push("");
  return lines;
}

/**
 * Build a standard unified diff for a whole commit. The commit detail API lists
 * the touched files; each file's original/modified contents come from
 * git_commit_diff. Throws when the commit cannot be read or has no textual diff,
 * so callers can surface an error toast.
 */
export async function buildCommitPatch(rootPath: string, commitId: string): Promise<string> {
  const detail = await api.gitCommitDetail(rootPath, commitId);
  const commit = detail.commit;
  const parts: string[] = [commitHeader(detail).join("\n").trimEnd()];
  let generated = 0;
  let readable = 0;

  for (const file of detail.files) {
    if (file.binary) {
      parts.push(
        [
          `diff --git a/${file.path} b/${file.path}`,
          `Binary files a/${file.path} and b/${file.path} differ`,
        ].join("\n"),
      );
      generated += 1;
      continue;
    }
    readable += 1;
    let diff: GitDiff;
    try {
      diff = await api.gitCommitDiff(rootPath, commit.id, file.path);
    } catch {
      continue;
    }
    const patch = filePatch(diff, file);
    if (!patch) continue;
    parts.push(patch);
    generated += 1;
  }

  if (generated === 0) {
    throw new Error(
      readable === 0 ? "The commit only contains binary changes" : "The commit diff could not be read",
    );
  }
  return parts.join("\n\n").replace(/\n+$/, "") + "\n";
}
