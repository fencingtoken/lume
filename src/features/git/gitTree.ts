import type { GitCommitFile, GitFileStatus, GitStatusEntry } from "@/types";

/** Stable severity order used for folder aggregates. */
const STATUS_ORDER: GitFileStatus[] = [
  "conflicted",
  "deleted",
  "modified",
  "added",
  "untracked",
  "renamed",
];

export interface GitTreeFile {
  kind: "file";
  name: string;
  relPath: string;
  entry: GitStatusEntry;
  /** Original path of a rename (commit rows show "old → new"); null otherwise. */
  oldPath: string | null;
}

export interface GitTreeDir {
  kind: "dir";
  name: string;
  path: string;
  /** Direct child folders, sorted by name. */
  dirs: GitTreeDir[];
  /** Direct child files, sorted by name. */
  files: GitTreeFile[];
  /** Number of files in the whole subtree. */
  count: number;
  /** Every status present in the subtree, most severe first. */
  statuses: GitFileStatus[];
}

export type GitTreeNode = GitTreeDir | GitTreeFile;

interface DirAcc {
  name: string;
  path: string;
  dirs: Map<string, DirAcc>;
  files: GitTreeFile[];
  /** File names already placed here; a linear scan was O(n^2) on wide folders. */
  names: Set<string>;
}

function compareName(a: { name: string }, b: { name: string }): number {
  return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
}

function finalizeDir(acc: DirAcc): GitTreeDir {
  const dirs = Array.from(acc.dirs.values())
    .sort(compareName)
    .map(finalizeDir);
  const files = [...acc.files].sort(compareName);
  // Aggregate from the finished children instead of re-flattening the whole
  // subtree at every level.
  const present = new Set<GitFileStatus>(files.map((file) => file.entry.status));
  let count = files.length;
  for (const dir of dirs) {
    count += dir.count;
    for (const status of dir.statuses) present.add(status);
  }
  return {
    kind: "dir",
    name: acc.name,
    path: acc.path,
    dirs,
    files,
    count,
    statuses: STATUS_ORDER.filter((status) => present.has(status)),
  };
}

function filesOfDir(dir: GitTreeDir): GitTreeFile[] {
  return [...dir.files, ...dir.dirs.flatMap(filesOfDir)];
}

/**
 * Build a collapsible directory tree from a flat git status list.
 *
 * The path is split on "/" and folders are synthesised on the fly; a folder is
 * never a git entry by itself, only an aggregate of the files below it.
 */
export function buildGitTree(entries: GitStatusEntry[]): GitTreeNode[] {
  const root: DirAcc = { name: "", path: "", dirs: new Map(), files: [], names: new Set() };
  for (const entry of entries) {
    const segments = entry.relPath.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    let dir = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index];
      const path = dir.path ? dir.path + "/" + segment : segment;
      let child = dir.dirs.get(segment);
      if (!child) {
        child = { name: segment, path, dirs: new Map(), files: [], names: new Set() };
        dir.dirs.set(segment, child);
      }
      dir = child;
    }
    const name = segments[segments.length - 1];
    if (dir.names.has(name)) continue;
    dir.names.add(name);
    dir.files.push({ kind: "file", name, relPath: entry.relPath, entry, oldPath: entry.oldPath ?? null });
  }
  const finalized = finalizeDir(root);
  finalized.dirs.sort(compareName);
  return [...finalized.dirs, ...finalized.files];
}

/** Every file entry below a node (a file node yields itself). */
export function filesInNode(node: GitTreeNode): GitTreeFile[] {
  if (node.kind === "file") return [node];
  return filesOfDir(node);
}

/**
 * buildGitTree for a commit's changed-file list.
 *
 * A commit carries two paths that a working-tree entry does not: `path` (the
 * new path; renames are grouped by it) and `oldPath` (the pre-rename path,
 * kept on the file node for the row title). Deleted files still group by their
 * last known path, and the folder status aggregates are the same six statuses.
 */
export function commitTreeEntries(files: GitCommitFile[]): GitStatusEntry[] {
  return files.map((file) => ({
    path: file.path,
    relPath: file.path,
    status: file.status,
    staged: false,
    oldPath: file.oldPath,
  }));
}

/** Collapsible directory tree for a commit's changed files. */
export function buildCommitTree(files: GitCommitFile[]): GitTreeNode[] {
  return buildGitTree(commitTreeEntries(files));
}

export interface GitTreeRow {
  node: GitTreeNode;
  /** 0 for a top-level folder/file. */
  depth: number;
}

/**
 * Flatten the nodes that are currently visible, depth-first, skipping the
 * children of closed folders. The caller supplies the open state so the same
 * traversal serves the default-expanded and >200-file one-level trees.
 */
export function visibleTreeRows(
  nodes: GitTreeNode[],
  isOpen: (node: GitTreeDir, depth: number) => boolean,
  depth = 0,
  out: GitTreeRow[] = [],
): GitTreeRow[] {
  for (const node of nodes) {
    out.push({ node, depth });
    if (node.kind === "dir" && isOpen(node, depth)) {
      visibleTreeRows([...node.dirs, ...node.files], isOpen, depth + 1, out);
    }
  }
  return out;
}

/** Folder paths above a file, outermost first: "a/b/c.ts" -> ["a", "a/b"]. */
export function pathAncestors(relPath: string): string[] {
  const segments = relPath.split("/").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < segments.length - 1; index += 1) {
    paths.push(segments.slice(0, index + 1).join("/"));
  }
  return paths;
}
