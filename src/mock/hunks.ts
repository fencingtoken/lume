import type { GitHunk, GitHunkOp, GitHunkSet } from "@/types";

/**
 * Browser mock of per-hunk staging (git_worktree_hunks / git_apply_hunk).
 * Each file keeps a mock index text next to HEAD and the worktree, so
 * "unstaged" hunks are index -> worktree and "staged" hunks HEAD -> index,
 * exactly like the Rust commands. Line diff is a plain LCS with 3 lines of
 * context; the fixtures are small.
 */

const CONTEXT = 3;
const mockIndex = new Map<string, string>();

type Op = { kind: " " | "-" | "+"; text: string };

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ kind: " ", text: a[i] });
      i += 1;
      j += 1;
    } else if (i < n && (j >= m || table[i + 1][j] >= table[i][j + 1])) {
      // Removals first within a run, like git.
      ops.push({ kind: "-", text: a[i] });
      i += 1;
    } else {
      ops.push({ kind: "+", text: b[j] });
      j += 1;
    }
  }
  return ops;
}

function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

interface RawHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  ops: Op[];
}

function hunksOf(before: string, after: string): RawHunk[] {
  const ops = diffLines(splitLines(before), splitLines(after));
  const changed = ops.map((op, index) => (op.kind === " " ? -1 : index)).filter((index) => index >= 0);
  if (changed.length === 0) return [];
  const groups: Array<[number, number]> = [];
  for (const index of changed) {
    const last = groups[groups.length - 1];
    if (last && index - last[1] <= CONTEXT * 2 + 1) last[1] = index;
    else groups.push([index, index]);
  }
  return groups.map(([first, last]) => {
    const from = Math.max(0, first - CONTEXT);
    const to = Math.min(ops.length - 1, last + CONTEXT);
    let oldLine = 1;
    let newLine = 1;
    for (let index = 0; index < from; index += 1) {
      if (ops[index].kind !== "+") oldLine += 1;
      if (ops[index].kind !== "-") newLine += 1;
    }
    const slice = ops.slice(from, to + 1);
    const oldLines = slice.filter((op) => op.kind !== "+").length;
    const newLines = slice.filter((op) => op.kind !== "-").length;
    return {
      oldStart: oldLines === 0 ? oldLine - 1 : oldLine,
      oldLines,
      newStart: newLines === 0 ? newLine - 1 : newLine,
      newLines,
      ops: slice,
    };
  });
}

function firstNewLine(start: number, lines: number): number {
  return lines === 0 ? start + 1 : Math.max(1, start);
}

function toHunk(raw: RawHunk, side: GitHunk["side"], anchorLine: number): GitHunk {
  const header = "@@ -" + raw.oldStart + "," + raw.oldLines + " +" + raw.newStart + "," + raw.newLines + " @@";
  const body = raw.ops.map((op) => op.kind + op.text + "\n").join("");
  return {
    id: side + ":" + raw.oldStart + "," + raw.oldLines + ":" + raw.newStart + "," + raw.newLines + ":" + fingerprint(body),
    side,
    header,
    oldStart: raw.oldStart,
    oldLines: raw.oldLines,
    newStart: raw.newStart,
    newLines: raw.newLines,
    anchorLine,
    body,
  };
}

function indexToWorktree(line: number, unstaged: RawHunk[]): number {
  let shift = 0;
  for (const hunk of unstaged) {
    const start = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    const end = start + hunk.oldLines;
    if (line < start) break;
    if (line < end) return firstNewLine(hunk.newStart, hunk.newLines);
    shift += hunk.newLines - hunk.oldLines;
  }
  return Math.max(1, line + shift);
}

/**
 * Lines added / removed between two texts (git_status line counts). Null past
 * the LCS table size the small fixtures never reach.
 */
export function mockLineCounts(before: string, after: string): { additions: number; deletions: number } | null {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length * b.length > 1_000_000) return null;
  let additions = 0;
  let deletions = 0;
  for (const op of diffLines(a, b)) {
    if (op.kind === "+") additions += 1;
    else if (op.kind === "-") deletions += 1;
  }
  return { additions, deletions };
}

export function mockWorktreeHunks(key: string, head: string, worktree: string): GitHunkSet {
  const index = mockIndex.get(key) ?? head;
  const unstagedRaw = hunksOf(index, worktree);
  const stagedRaw = hunksOf(head, index);
  return {
    unstaged: unstagedRaw.map((raw) => toHunk(raw, "unstaged", firstNewLine(raw.newStart, raw.newLines))),
    staged: stagedRaw.map((raw) =>
      toHunk(raw, "staged", indexToWorktree(firstNewLine(raw.newStart, raw.newLines), unstagedRaw)),
    ),
    unsupported: null,
  };
}

/** Replace the hunk's lines on one side of `text` with its lines from the other side. */
function patch(text: string, raw: RawHunk, reverse: boolean): string {
  const lines = splitLines(text);
  const start = reverse ? firstNewLine(raw.newStart, raw.newLines) - 1 : firstNewLine(raw.oldStart, raw.oldLines) - 1;
  const count = reverse ? raw.newLines : raw.oldLines;
  const replacement = raw.ops.filter((op) => op.kind === " " || op.kind === (reverse ? "-" : "+")).map((op) => op.text);
  lines.splice(start, count, ...replacement);
  return lines.length ? lines.join("\n") + "\n" : "";
}

/**
 * Apply one hunk. Returns the new worktree text for a discard (the caller
 * stores it), or null when only the mock index changed.
 */
export function mockApplyHunk(
  key: string,
  head: string,
  worktree: string,
  hunk: Pick<GitHunk, "side" | "header" | "body">,
  op: GitHunkOp,
): string | null {
  const index = mockIndex.get(key) ?? head;
  const raws = hunk.side === "staged" ? hunksOf(head, index) : hunksOf(index, worktree);
  const side = hunk.side === "staged" ? "staged" : "unstaged";
  const raw = raws.find((candidate) => {
    const listed = toHunk(candidate, side, 1);
    return listed.header === hunk.header && listed.body === hunk.body;
  });
  if (!raw) throw new Error("GIT_HUNK_STALE: The file changed since this diff was shown");
  if (side === "unstaged" && op === "stage") {
    mockIndex.set(key, patch(index, raw, false));
    return null;
  }
  if (side === "staged" && op === "unstage") {
    mockIndex.set(key, patch(index, raw, true));
    return null;
  }
  if (side === "unstaged" && op === "discard") return patch(worktree, raw, true);
  throw new Error("GIT_HUNK: This hunk action does not apply to that side");
}

/** e2e reset: forget every partially staged file. */
export function resetMockHunks(): void {
  mockIndex.clear();
}
