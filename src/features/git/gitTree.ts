import type { GitFileStatus, GitStatusEntry } from "@/types";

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
}

function compareName(a: { name: string }, b: { name: string }): number {
  return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
}

function finalizeDir(acc: DirAcc): GitTreeDir {
  const dirs = Array.from(acc.dirs.values())
    .sort(compareName)
    .map(finalizeDir);
  const files = [...acc.files].sort(compareName);
  const all = [...dirs.flatMap(filesOfDir), ...files];
  const statuses = STATUS_ORDER.filter((status) => all.some((file) => file.entry.status === status));
  return {
    kind: "dir",
    name: acc.name,
    path: acc.path,
    dirs,
    files,
    count: all.length,
    statuses,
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
  const root: DirAcc = { name: "", path: "", dirs: new Map(), files: [] };
  for (const entry of entries) {
    const segments = entry.relPath.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    let dir = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const segment = segments[index];
      const path = dir.path ? dir.path + "/" + segment : segment;
      let child = dir.dirs.get(segment);
      if (!child) {
        child = { name: segment, path, dirs: new Map(), files: [] };
        dir.dirs.set(segment, child);
      }
      dir = child;
    }
    const name = segments[segments.length - 1];
    if (dir.files.some((file) => file.name === name)) continue;
    dir.files.push({ kind: "file", name, relPath: entry.relPath, entry });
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
