// Identity-preserving tree builds for the Changes pane. Pure (no React) so the
// node --test unit suite can load it directly.
import type { GitStatusEntry } from "@/types";
import { buildGitTree, type GitTreeNode } from "./gitTree";

// Status lists are immutable store snapshots; the raw tree is cached by list
// identity so the panel's collapse-all keys and the section share one build.
const treeCache = new WeakMap<GitStatusEntry[], GitTreeNode[]>();

/** buildGitTree, cached per status list. Callers must not mutate the result. */
export function cachedGitTree(entries: GitStatusEntry[]): GitTreeNode[] {
  let tree = treeCache.get(entries);
  if (!tree) {
    tree = buildGitTree(entries);
    treeCache.set(entries, tree);
  }
  return tree;
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function indexTree(nodes: GitTreeNode[], into: Map<string, GitTreeNode>): Map<string, GitTreeNode> {
  for (const node of nodes) {
    if (node.kind === "file") {
      into.set("f:" + node.relPath, node);
    } else {
      into.set("d:" + node.path, node);
      indexTree(node.dirs, into);
      indexTree(node.files, into);
    }
  }
  return into;
}

function reuseNode<T extends GitTreeNode>(node: T, previous: Map<string, GitTreeNode>): T {
  if (node.kind === "file") {
    const old = previous.get("f:" + node.relPath);
    return old?.kind === "file" && old.entry === node.entry && old.name === node.name ? (old as T) : node;
  }
  const dirs = node.dirs.map((child) => reuseNode(child, previous));
  const files = node.files.map((child) => reuseNode(child, previous));
  const old = previous.get("d:" + node.path);
  if (
    old?.kind === "dir" &&
    old.name === node.name &&
    old.count === node.count &&
    sameItems(old.statuses, node.statuses) &&
    sameItems(old.dirs, dirs) &&
    sameItems(old.files, files)
  ) {
    return old as T;
  }
  return { ...node, dirs, files };
}

/**
 * Keeps the previous node object for every folder / file whose subtree did not
 * change, so a one-file stage only re-renders that file's ancestor folders.
 */
export function stabilizeTree(previous: GitTreeNode[], next: GitTreeNode[]): GitTreeNode[] {
  if (previous.length === 0) return next;
  const index = indexTree(previous, new Map());
  const nodes = next.map((node) => reuseNode(node, index));
  return sameItems(previous, nodes) ? previous : nodes;
}
