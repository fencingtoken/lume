/** Pure folder-tree model for the read-only ZIP archive viewer. */

import type { EntryStream } from "./entryRead";
import { basenameOf, kindForPath, type ZipEntryKind } from "./format";

/** Upper bound on parsed entries. Larger archives still open, but the listing is capped. */
export const MAX_ARCHIVE_ENTRIES = 5000;
/** Upper bound on rendered rows when a lot of folders are expanded at once. */
export const MAX_VISIBLE_ROWS = 1200;

/**
 * One archive entry as the tree needs it: a JSZip object (which keeps the
 * size fields on a private _data object, read defensively) or an entry of the
 * native zip_list command. The name is always the raw stored name.
 */
export interface ZipEntryHandle {
  name: string;
  dir: boolean;
  date: Date | null;
  /** JSZip only: inflates the whole entry. */
  async?(type: "uint8array"): Promise<Uint8Array>;
  /** Chunked inflation, used to stop reading oversized entries early. */
  internalStream?(type: "uint8array"): EntryStream;
  _data?: {
    compressedSize?: number;
    uncompressedSize?: number;
  };
}

export interface ArchiveNode {
  /** Normalized path relative to the archive root (empty for the synthetic root). */
  path: string;
  name: string;
  dir: boolean;
  /** 0 for root-level entries. */
  depth: number;
  /** File: uncompressed bytes. Folder: sum of descendant file bytes. */
  size: number;
  compressed: number;
  /** Latest known entry date for folders; the entry date for files. */
  date: Date | null;
  kind: ZipEntryKind;
  /** Number of descendant files (folders only; files report 1). */
  fileCount: number;
  /** Number of descendant entries, files and folders (folders only). */
  itemCount: number;
  children: ArchiveNode[];
}

export interface ArchiveCounts {
  files: number;
  folders: number;
  bytes: number;
}

export interface ArchiveTree {
  root: ArchiveNode;
  nodesByPath: Map<string, ArchiveNode>;
  handles: Map<string, ZipEntryHandle>;
  counts: ArchiveCounts;
  /** True when the entry cap was hit while parsing. */
  truncated: boolean;
}

/** A visible row in the folder tree. */
export interface ArchiveRow {
  node: ArchiveNode;
  depth: number;
}

/**
 * C0/C1 controls and the bidi embedding, override and isolate controls. They
 * are invisible in a listing, and an override can make "invoice\u202Efdp.exe"
 * read as "invoiceexe.pdf", so displayed names show U+FFFD in their place.
 */
const UNSAFE_DISPLAY_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const IGNORED_ROOT = "__MACOSX";
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/**
 * Normalizes a raw ZIP entry name and drops unsafe/empty segments.
 * Windows separators, ./ prefixes, duplicate slashes and .. traversal are
 * flattened so the display tree can never escape its synthetic root, and
 * control characters are replaced so a name cannot disguise itself. The path
 * is display-only: entry contents are read through the original JSZip handle.
 */
export function cleanEntryPath(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      clean.pop();
      continue;
    }
    clean.push(part.replace(UNSAFE_DISPLAY_CHARS, "\uFFFD"));
  }
  return clean.join("/");
}

function isIgnoredPath(path: string): boolean {
  if (!path) return true;
  if (path === IGNORED_ROOT || path.startsWith(IGNORED_ROOT + "/")) return true;
  const name = basenameOf(path);
  if (IGNORED_NAMES.has(name)) return true;
  // AppleDouble resource forks (._name) are metadata, never user content.
  if (name.startsWith("._")) return true;
  return false;
}

function createFolder(path: string): ArchiveNode {
  return {
    path,
    name: path ? basenameOf(path) : "",
    dir: true,
    depth: path ? path.split("/").length - 1 : 0,
    size: 0,
    compressed: 0,
    date: null,
    kind: "binary",
    fileCount: 0,
    itemCount: 0,
    children: [],
  };
}

function compareNodes(left: ArchiveNode, right: ArchiveNode): number {
  // Folders first, then natural, case-insensitive name order. Archive order is
  // deliberately not preserved: ZIP producers rarely write a stable order.
  if (left.dir !== right.dir) return left.dir ? -1 : 1;
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
}

function sortTree(node: ArchiveNode): void {
  node.children.sort(compareNodes);
  for (const child of node.children) {
    if (child.dir) sortTree(child);
  }
}

function aggregate(node: ArchiveNode): void {
  if (!node.dir) {
    node.fileCount = 1;
    node.itemCount = 0;
    return;
  }
  let size = 0;
  let compressed = 0;
  let files = 0;
  let items = 0;
  let date: Date | null = null;
  for (const child of node.children) {
    aggregate(child);
    size += child.size;
    compressed += child.compressed;
    if (child.dir) {
      files += child.fileCount;
      items += child.itemCount + 1;
    } else {
      files += 1;
      items += 1;
    }
    if (child.date && (!date || child.date.getTime() > date.getTime())) date = child.date;
  }
  node.size = size;
  node.compressed = compressed;
  node.fileCount = files;
  node.itemCount = items;
  node.date = date;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && value >= 0 && Number.isFinite(value) ? value : 0;
}

/**
 * Builds a folder tree from the flat JSZip file map.
 *
 * Folders may be implied by nested file paths or written explicitly (with a
 * trailing slash); duplicate folder entries are merged. Junk such as
 * __MACOSX, .DS_Store and AppleDouble files never reaches the UI.
 */
export function buildArchiveTree(
  files: Iterable<ZipEntryHandle>,
  limit: number = MAX_ARCHIVE_ENTRIES,
): ArchiveTree {
  const root = createFolder("");
  const nodesByPath = new Map<string, ArchiveNode>([["", root]]);
  const handles = new Map<string, ZipEntryHandle>();
  let filesCount = 0;
  let foldersCount = 0;
  let totalBytes = 0;
  let truncated = false;

  const ensureFolder = (path: string): ArchiveNode | null => {
    if (!path) return root;
    const existing = nodesByPath.get(path);
    if (existing) return existing.dir ? existing : null;
    if (filesCount + foldersCount >= limit) {
      truncated = true;
      return null;
    }
    const slash = path.lastIndexOf("/");
    const parent = ensureFolder(slash < 0 ? "" : path.slice(0, slash));
    if (!parent) return null;
    const node = createFolder(path);
    parent.children.push(node);
    nodesByPath.set(path, node);
    foldersCount += 1;
    return node;
  };

  for (const entry of files) {
    const path = cleanEntryPath(entry.name);
    if (!path || isIgnoredPath(path)) continue;
    const explicitDir = entry.dir || /[\\/]$/.test(entry.name.trim());
    if (filesCount + foldersCount >= limit) {
      truncated = true;
      break;
    }
    if (explicitDir) {
      ensureFolder(path);
      continue;
    }
    const existing = nodesByPath.get(path);
    if (existing) {
      // A folder with the same name wins; duplicate file entries keep the first.
      continue;
    }
    const slash = path.lastIndexOf("/");
    const parent = ensureFolder(slash < 0 ? "" : path.slice(0, slash));
    if (!parent) {
      truncated = true;
      continue;
    }
    const rawDate = entry.date;
    const date = rawDate instanceof Date && !Number.isNaN(rawDate.getTime()) ? rawDate : null;
    const size = numberOrZero(entry._data?.uncompressedSize);
    const node: ArchiveNode = {
      path,
      name: basenameOf(path),
      dir: false,
      depth: path.split("/").length - 1,
      size,
      compressed: numberOrZero(entry._data?.compressedSize),
      date,
      kind: kindForPath(path),
      fileCount: 1,
      itemCount: 0,
      children: [],
    };
    parent.children.push(node);
    nodesByPath.set(path, node);
    handles.set(path, entry);
    filesCount += 1;
    totalBytes += size;
  }

  sortTree(root);
  aggregate(root);

  return {
    root,
    nodesByPath,
    handles,
    counts: { files: filesCount, folders: foldersCount, bytes: totalBytes },
    truncated,
  };
}

/**
 * Flattens the tree according to the expanded set. Collapsed folders contribute
 * one row; only expanded branches are materialized, which keeps huge archives
 * cheap until the user asks for their contents.
 */
export function visibleTreeRows(
  tree: ArchiveTree,
  expanded: ReadonlySet<string>,
  cap: number = MAX_VISIBLE_ROWS,
): { rows: ArchiveRow[]; hidden: number } {
  const rows: ArchiveRow[] = [];
  let hidden = 0;
  const countRows = (node: ArchiveNode, open: ReadonlySet<string>): number => {
    let count = 1;
    if (node.dir && open.has(node.path)) {
      for (const child of node.children) count += countRows(child, open);
    }
    return count;
  };
  const walk = (node: ArchiveNode, depth: number): void => {
    for (const child of node.children) {
      if (rows.length >= cap) {
        hidden += countRows(child, expanded);
        continue;
      }
      rows.push({ node: child, depth });
      if (child.dir && expanded.has(child.path)) walk(child, depth + 1);
    }
  };
  walk(tree.root, 0);
  return { rows, hidden };
}

/** Flat search results across the whole tree (folders and files). */
export function filterTreeRows(tree: ArchiveTree, term: string): ArchiveRow[] {
  const needle = term.trim().toLowerCase();
  if (!needle) return [];
  const matches: ArchiveRow[] = [];
  for (const node of tree.nodesByPath.values()) {
    if (!node.path) continue;
    if (node.path.toLowerCase().includes(needle)) matches.push({ node, depth: 0 });
  }
  matches.sort((left, right) => {
    if (left.node.dir !== right.node.dir) return left.node.dir ? -1 : 1;
    return left.node.path.localeCompare(right.node.path, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });
  return matches;
}

/** Every folder path in the tree (excluding the synthetic root), for expand-all. */
export function allFolderPaths(tree: ArchiveTree): Set<string> {
  const paths = new Set<string>();
  for (const node of tree.nodesByPath.values()) {
    if (node.dir && node.path) paths.add(node.path);
  }
  return paths;
}

/** First previewable file: root-level files first, then the first descendant. */
export function firstFilePath(root: ArchiveNode): string | null {
  for (const child of root.children) {
    if (!child.dir) return child.path;
  }
  const queue = [...root.children];
  while (queue.length) {
    const node = queue.shift();
    if (!node) break;
    if (!node.dir) return node.path;
    queue.push(...node.children);
  }
  return null;
}
