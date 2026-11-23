import type { FileNode, GitFileStatus, GitStatusEntry } from "@/types";
import type { TKey } from "@/i18n";

const PRIORITY: GitFileStatus[] = [
  "conflicted",
  "modified",
  "added",
  "deleted",
  "renamed",
  "untracked",
];

const RANK = new Map<GitFileStatus, number>(PRIORITY.map((status, index) => [status, index]));

export const GIT_STATUS_BADGE: Record<GitFileStatus, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  untracked: "U",
  renamed: "R",
  conflicted: "C",
};

export const GIT_STATUS_KEY: Record<GitFileStatus, TKey> = {
  modified: "explorer.gitModified",
  added: "explorer.gitAdded",
  deleted: "explorer.gitDeleted",
  untracked: "explorer.gitUntracked",
  renamed: "explorer.gitRenamed",
  conflicted: "explorer.gitConflicted",
};

export const GIT_STATUS_CLASS: Record<GitFileStatus, string> = {
  modified: "is-modified",
  added: "is-added",
  deleted: "is-deleted",
  untracked: "is-untracked",
  renamed: "is-renamed",
  conflicted: "is-conflicted",
};

export interface DirGitSummary {
  count: number;
  status: GitFileStatus;
}

export interface GitStatusIndex {
  files: Map<string, GitStatusEntry>;
  dirs: Map<string, DirGitSummary>;
  total: number;
}

const EMPTY_INDEX: GitStatusIndex = { files: new Map(), dirs: new Map(), total: 0 };

export function buildGitStatusIndex(entries: GitStatusEntry[] | undefined): GitStatusIndex {
  if (!entries || entries.length === 0) return EMPTY_INDEX;
  const files = new Map<string, GitStatusEntry>();
  const dirs = new Map<string, DirGitSummary>();
  for (const entry of entries) {
    files.set(entry.relPath, entry);
    const parts = entry.relPath.split("/");
    for (let depth = parts.length - 1; depth > 0; depth -= 1) {
      const dir = parts.slice(0, depth).join("/");
      const current = dirs.get(dir);
      if (!current) {
        dirs.set(dir, { count: 1, status: entry.status });
      } else {
        current.count += 1;
        if ((RANK.get(entry.status) ?? 99) < (RANK.get(current.status) ?? 99)) {
          current.status = entry.status;
        }
      }
    }
  }
  return { files, dirs, total: entries.length };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function sortFileNodes(nodes: FileNode[]): FileNode[] {
  return [...nodes].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return collator.compare(a.name, b.name);
  });
}
