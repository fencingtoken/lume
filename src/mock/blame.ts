import type { GitBlame, GitBlameCommit, GitBlameHunk, GitCommit, GitFileAt, GitLineBefore } from "@/types";

/**
 * Browser-mock history for git_blame / git_file_at / git_line_before.
 *
 * Every tracked file gets a deterministic, linear history over a fixed pool of
 * commits (several authors, spread over about six years). The HEAD text of a
 * file is cut into chunks; each chunk carries a chain of commits (newest
 * first) that last touched it, so a line can be followed back through up to
 * three versions. Older versions of a chunk drop its trailing lines, which
 * gives the parent revisions real, visible differences. The worktree blame
 * diffs the saved text against HEAD (common prefix / suffix), so edited or
 * added lines come back as uncommitted (commit null).
 */

export interface MockBlameContext {
  /** True when the folder root is a Git repository in the mock. */
  isGit: (root: string) => boolean;
  /** Worktree status of a file, when it has one. */
  status: (root: string, rel: string) => string | null;
  /** Saved text; undefined when the file does not exist, null for binary files. */
  saved: (root: string, rel: string) => string | null | undefined;
  /** Text at HEAD before mock commits (fixture content, original README). */
  original: (root: string, rel: string) => string | null | undefined;
}

const DAY = 86_400;

interface PoolEntry {
  short: string;
  author: string;
  email: string;
  days: number;
  summary: string;
  body: string;
}

// Oldest first. Index order is history order: the parent of POOL[i] is POOL[i - 1].
const POOL_SPEC: PoolEntry[] = [
  { short: "5e0a9b1", author: "Sora Park", email: "sora@lume.local", days: 2010, summary: "init: project skeleton", body: "First import of the reader shell." },
  { short: "8c41d2e", author: "Alexandria Montgomery-Whitfield", email: "alexandria@lume.local", days: 1460, summary: "feat: workspace model and persistence", body: "Workspaces keep their tabs, expanded folders and reading positions.\n\nState is written atomically next to the app support folder." },
  { short: "b7f3a60", author: "李明", email: "liming@lume.local", days: 1150, summary: "refactor: split the viewer registry", body: "Each viewer loads on demand; the code viewer stays in the entry chunk." },
  { short: "2d9e4c7", author: "Ilya Novak", email: "ilya@lume.local", days: 760, summary: "fix: keep scroll position across reloads", body: "An external change no longer jumps to the top of the file." },
  { short: "e4a1f08", author: "Mira Chen", email: "mira@lume.local", days: 540, summary: "feat: git status in the explorer", body: "Modified, added and untracked files get a quiet colour in the tree.\nFolders roll up the state of their children." },
  { short: "71c6b3d", author: "Sora Park", email: "sora@lume.local", days: 300, summary: "perf: virtualize long trees", body: "Only visible rows are rendered; 50k entries scroll at 60 fps." },
  { short: "a1b2c3d", author: "Mira Chen", email: "mira@lume.local", days: 150, summary: "feat: light text editing", body: "Editing is opt-in. Saves check the disk mtime first so another writer is never overwritten.\n\nRefs: LUME-118" },
  { short: "c9d8e7f", author: "Ilya Novak", email: "ilya@lume.local", days: 60, summary: "fix: tab order after closing a split", body: "Closing the secondary pane keeps the tab strip order." },
  { short: "f0e1d2c", author: "李明", email: "liming@lume.local", days: 23, summary: "feat: command palette groups", body: "Commands are grouped by area and searchable in both languages." },
  { short: "3b5a7c9", author: "Mira Chen", email: "mira@lume.local", days: 2, summary: "chore: tidy imports and comments", body: "No behaviour change." },
];

const fullId = (short: string) => (short + "0123456789abcdef0123456789abcdef0").slice(0, 40);

const nowSeconds = () => Math.floor(Date.now() / 1000);

function poolCommit(index: number): GitBlameCommit {
  const spec = POOL_SPEC[index];
  return {
    oid: fullId(spec.short),
    shortOid: spec.short,
    author: spec.author,
    authorEmail: spec.email,
    // Hour offsets keep two commits of one day apart.
    time: nowSeconds() - spec.days * DAY - index * 3600,
    summary: spec.summary,
    message: spec.summary + "\n\n" + spec.body,
    parents: index > 0 ? [fullId(POOL_SPEC[index - 1].short)] : [],
    isBoundary: index === 0,
  };
}

const poolIndex = (id: string) => POOL_SPEC.findIndex((spec) => fullId(spec.short) === id || spec.short === id);
const HEAD_INDEX = POOL_SPEC.length - 1;

/** GitCommit shape of a pool commit, for git_commit_detail and the commit view. */
export function mockBlameCommit(id: string): GitCommit | null {
  const index = poolIndex(id);
  if (index < 0) return null;
  const commit = poolCommit(index);
  const spec = POOL_SPEC[index];
  return {
    id: commit.oid,
    shortId: commit.shortOid,
    summary: spec.summary,
    body: spec.body,
    author: spec.author,
    email: spec.email,
    time: commit.time * 1000,
    parents: commit.parents,
    refs: [],
    localOnly: false,
  };
}

/** HEAD text overrides set by the e2e seam (a file "committed" as it is now). */
const headOverrides = new Map<string, string>();

interface Chunk {
  lines: string[];
  /** Commits that touched the chunk, newest first (strictly descending indices). */
  chain: number[];
}

function hash(text: string): number {
  let value = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

function rng(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

const splitLines = (text: string) => text.split("\n");

function chunksOf(rel: string, head: string): Chunk[] {
  const lines = splitLines(head);
  const random = rng(hash(rel));
  const chunks: Chunk[] = [];
  let index = 0;
  while (index < lines.length) {
    const size = Math.min(lines.length - index, 1 + Math.floor(random() * random() * 14));
    let chain: number[];
    if (chunks.length === 0) {
      // The first chunk always goes back three versions, so "view the version
      // before" can be followed twice from line 1 of any file.
      chain = [7, 4, 1];
    } else {
      const newest = Math.floor(random() * POOL_SPEC.length);
      chain = [newest];
      const depth = Math.floor(random() * 3);
      for (let level = 0; level < depth; level += 1) {
        const last = chain[chain.length - 1];
        if (last === 0) break;
        chain.push(Math.floor(random() * last));
      }
    }
    chunks.push({ lines: lines.slice(index, index + size), chain });
    index += size;
  }
  return chunks;
}

interface Placed {
  chunk: number;
  commit: number;
  start: number;
  lines: string[];
}

/** Text layout of a file at pool revision rev: the chunks that exist then. */
function layoutAt(chunks: Chunk[], rev: number): Placed[] {
  const out: Placed[] = [];
  let line = 1;
  chunks.forEach((chunk, index) => {
    const level = chunk.chain.findIndex((commit) => commit <= rev);
    if (level < 0) return;
    const keep = Math.max(1, chunk.lines.length - level);
    const lines = chunk.lines.slice(0, keep);
    out.push({ chunk: index, commit: chunk.chain[level], start: line, lines });
    line += lines.length;
  });
  return out;
}

/** Start line of every chunk at every revision: starts[rev][chunk] (0 = absent). */
function chunkStarts(chunks: Chunk[]): Int32Array[] {
  return POOL_SPEC.map((_, rev) => {
    const starts = new Int32Array(chunks.length);
    for (const placed of layoutAt(chunks, rev)) starts[placed.chunk] = placed.start;
    return starts;
  });
}

type FileState = "ok" | "not-repo" | "untracked" | "binary" | "missing";

function headText(ctx: MockBlameContext, root: string, rel: string): string | null | undefined {
  const override = headOverrides.get(root + "/" + rel);
  if (override !== undefined) return override;
  const original = ctx.original(root, rel);
  if (typeof original !== "string") return original;
  // A modified file differs from HEAD: drop three lines from its HEAD text so
  // the worktree blame shows them as uncommitted.
  if (ctx.status(root, rel) === "modified" && !rel.endsWith("README.md")) {
    const lines = splitLines(original);
    if (lines.length > 8) return [...lines.slice(0, 4), ...lines.slice(7)].join("\n");
  }
  return original;
}

function fileState(ctx: MockBlameContext, root: string, rel: string): FileState {
  if (!ctx.isGit(root)) return "not-repo";
  const status = ctx.status(root, rel);
  if (status === "untracked") return "untracked";
  const saved = ctx.saved(root, rel);
  if (saved === undefined) return "missing";
  if (saved === null) return "binary";
  return "ok";
}

const emptyBlame = (state: GitBlame["state"], rel: string, rev: string | null): GitBlame => ({
  state,
  relPath: rel,
  rev,
  lineCount: 0,
  partial: false,
  hunks: [],
  commits: {},
});

interface LineOwner {
  /** Pool commit index, or -1 for an uncommitted line. */
  commit: number;
  chunk: number;
  origLine: number;
}

function ownersAt(chunks: Chunk[], rev: number): LineOwner[] {
  const owners: LineOwner[] = [];
  const starts = chunkStarts(chunks);
  for (const placed of layoutAt(chunks, rev)) {
    // Start line of the chunk in the version of the commit that last wrote it.
    const start = starts[placed.commit][placed.chunk] || placed.start;
    placed.lines.forEach((_, offset) => {
      owners.push({ commit: placed.commit, chunk: placed.chunk, origLine: start + offset });
    });
  }
  return owners;
}

function hunksFrom(owners: LineOwner[], rel: string): GitBlameHunk[] {
  const hunks: GitBlameHunk[] = [];
  owners.forEach((owner, index) => {
    const line = index + 1;
    const last = hunks[hunks.length - 1];
    const commit = owner.commit < 0 ? null : fullId(POOL_SPEC[owner.commit].short);
    const previous = owners[index - 1];
    const continues =
      last &&
      last.commit === commit &&
      previous &&
      previous.chunk === owner.chunk &&
      (commit === null || last.origStartLine + (line - last.startLine) === owner.origLine);
    if (continues) {
      last.endLine = line;
      return;
    }
    hunks.push({
      startLine: line,
      endLine: line,
      commit,
      origPath: rel,
      origStartLine: commit === null ? line : owner.origLine,
    });
  });
  return hunks;
}

function finish(rel: string, rev: string | null, owners: LineOwner[], range: { startLine: number; endLine: number } | null): GitBlame {
  let hunks = hunksFrom(owners, rel);
  if (range) hunks = hunks.filter((hunk) => hunk.endLine >= range.startLine && hunk.startLine <= range.endLine);
  const commits: Record<string, GitBlameCommit> = {};
  for (const hunk of hunks) {
    if (!hunk.commit || commits[hunk.commit]) continue;
    commits[hunk.commit] = poolCommit(poolIndex(hunk.commit));
  }
  return { state: "ok", relPath: rel, rev, lineCount: owners.length, partial: Boolean(range), hunks, commits };
}

export function mockGitBlame(
  ctx: MockBlameContext,
  root: string,
  rel: string,
  rev: string | null,
  range: { startLine: number; endLine: number } | null,
): GitBlame {
  if (rev !== null) {
    const index = poolIndex(rev);
    if (index < 0) throw new Error("mock: unknown revision " + rev);
    if (!ctx.isGit(root)) return emptyBlame("not-repo", rel, rev);
    const head = headText(ctx, root, rel);
    if (typeof head !== "string") return emptyBlame(head === null ? "binary" : "missing", rel, fullId(POOL_SPEC[index].short));
    const owners = ownersAt(chunksOf(rel, head), index);
    if (owners.length === 0) return emptyBlame("missing", rel, fullId(POOL_SPEC[index].short));
    return finish(rel, fullId(POOL_SPEC[index].short), owners, range);
  }
  const state = fileState(ctx, root, rel);
  if (state !== "ok") return emptyBlame(state, rel, null);
  const saved = ctx.saved(root, rel) as string;
  const head = headText(ctx, root, rel);
  if (typeof head !== "string") {
    // Added in the index but never committed: every line is uncommitted.
    const owners = splitLines(saved).map((_, i) => ({ commit: -1, chunk: -1, origLine: i + 1 }));
    return finish(rel, null, owners, range);
  }
  const chunks = chunksOf(rel, head);
  const headOwners = ownersAt(chunks, HEAD_INDEX);
  const headLines = splitLines(head);
  const savedLines = splitLines(saved);
  let prefix = 0;
  while (prefix < headLines.length && prefix < savedLines.length && headLines[prefix] === savedLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < headLines.length - prefix &&
    suffix < savedLines.length - prefix &&
    headLines[headLines.length - 1 - suffix] === savedLines[savedLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const owners: LineOwner[] = savedLines.map((_, i) => {
    if (i < prefix) return headOwners[i];
    if (i >= savedLines.length - suffix) return headOwners[headLines.length - (savedLines.length - i)];
    return { commit: -1, chunk: -1, origLine: i + 1 };
  });
  return finish(rel, null, owners, range);
}

export function mockGitFileAt(ctx: MockBlameContext, root: string, rel: string, rev: string): GitFileAt {
  const index = poolIndex(rev);
  if (index < 0) throw new Error("mock: unknown revision " + rev);
  const id = fullId(POOL_SPEC[index].short);
  const parentId = index > 0 ? fullId(POOL_SPEC[index - 1].short) : null;
  const head = headText(ctx, root, rel);
  const base = { relPath: rel, rev: id, shortRev: POOL_SPEC[index].short, truncated: false, parentId };
  if (head === null) return { ...base, state: "binary", text: "", parentPath: null };
  if (head === undefined) return { ...base, state: "missing", text: "", parentPath: null };
  const chunks = chunksOf(rel, head);
  const placed = layoutAt(chunks, index);
  if (placed.length === 0) return { ...base, state: "missing", text: "", parentPath: null };
  const parentExists = index > 0 && layoutAt(chunks, index - 1).length > 0;
  return {
    ...base,
    state: "ok",
    text: placed.flatMap((item) => item.lines).join("\n"),
    parentPath: parentExists ? rel : null,
  };
}

export function mockGitLineBefore(
  ctx: MockBlameContext,
  root: string,
  commit: string,
  rel: string,
  line: number,
): GitLineBefore {
  const index = poolIndex(commit);
  if (index < 0) throw new Error("mock: unknown revision " + commit);
  const none = { parentId: null, parentShortId: null, relPath: null, line: null, exact: false };
  if (index === 0) return { state: "root-commit", ...none };
  const head = headText(ctx, root, rel);
  if (typeof head !== "string") return { state: "not-in-parent", ...none };
  const chunks = chunksOf(rel, head);
  const parent = { parentId: fullId(POOL_SPEC[index - 1].short), parentShortId: POOL_SPEC[index - 1].short };
  const before = layoutAt(chunks, index - 1);
  if (before.length === 0) return { state: "not-in-parent", ...none, ...parent };
  const at = layoutAt(chunks, index);
  const holder = at.find((item) => line >= item.start && line < item.start + item.lines.length);
  if (!holder) return { state: "ok", ...parent, relPath: rel, line: 1, exact: false };
  const offset = line - holder.start;
  const same = before.find((item) => item.chunk === holder.chunk);
  if (same) {
    const exact = offset < same.lines.length;
    return { state: "ok", ...parent, relPath: rel, line: same.start + Math.min(offset, same.lines.length - 1), exact };
  }
  // The commit added the whole chunk: the nearest earlier line that existed.
  const earlier = before.filter((item) => item.chunk < holder.chunk).pop();
  const nearest = earlier ? earlier.start + earlier.lines.length - 1 : 1;
  return { state: "ok", ...parent, relPath: rel, line: nearest, exact: false };
}

/** Simulated cost: a full blame of a long file takes longer than a range. */
export function mockBlameDelay(lineCount: number, partial: boolean): number {
  if (partial) return 25;
  return Math.min(400, 40 + Math.round(lineCount / 100));
}

declare global {
  interface Window {
    /** e2e seam: make the file's current saved text its HEAD version. */
    __lumeMockBlameCommit?: (path: string, text: string) => void;
    /** e2e seam: drop every __lumeMockBlameCommit override. */
    __lumeMockBlameReset?: () => void;
  }
}

if (typeof window !== "undefined") {
  window.__lumeMockBlameCommit = (path: string, text: string) => {
    headOverrides.set(path, text);
  };
  window.__lumeMockBlameReset = () => headOverrides.clear();
}
