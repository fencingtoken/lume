import type { FileNode } from "@/types";
import { WATCH_PATH_CAP } from "@/lib/watcherLimits";

/** Parent folder of a workspace-relative path; "" is the tree root. */
export function parentRel(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function cleanRel(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

const EXCLUDE_PATH = ".git/info/exclude";

/**
 * For a git rule file (a `.gitignore`, or the exclude file the watcher
 * reports as `<repo>/.git/info/exclude`), the folder whose listings it
 * governs: every loaded folder at or below it may show or hide entries now.
 * `null` for any other path.
 */
export function ruleScope(path: string): string | null {
  if (path === EXCLUDE_PATH) return "";
  if (path.endsWith("/" + EXCLUDE_PATH)) return path.slice(0, -EXCLUDE_PATH.length - 1);
  const folder = parentRel(path);
  if (path.slice(folder ? folder.length + 1 : 0) !== ".gitignore") return null;
  return folder.split("/").includes(".git") ? null : folder;
}

/**
 * Loaded folders whose listing an external change can have altered: the
 * parent of every changed path (an entry appeared, vanished or changed kind),
 * the changed path itself when it is a loaded folder, and every loaded folder
 * below a changed path (a folder replaced or moved as a whole). Folders the
 * batch did not touch keep their listing, so a burst of writes in one folder
 * no longer re-reads every folder the reader ever expanded.
 */
export function dirsToRefresh(changed: Iterable<string>, loaded: Iterable<string>): string[] {
  const paths = new Set<string>();
  const parents = new Set<string>();
  // Folders governed by a changed rule file: a rule edit changes what every
  // listing below it shows, not only the folder that holds the file.
  const scopes = new Set<string>();
  let everything = false;
  for (const raw of changed) {
    const path = cleanRel(raw);
    if (!path) {
      everything = true;
      break;
    }
    paths.add(path);
    parents.add(parentRel(path));
    const scope = ruleScope(path);
    if (scope !== null) scopes.add(scope);
  }
  if (scopes.has("")) everything = true;
  const targets: string[] = [];
  for (const dir of loaded) {
    if (everything || parents.has(dir) || scopes.has(dir)) {
      targets.push(dir);
      continue;
    }
    for (let cursor = dir; cursor; cursor = parentRel(cursor)) {
      if (paths.has(cursor) || scopes.has(cursor)) {
        targets.push(dir);
        break;
      }
    }
  }
  return targets;
}

/** True when two listings render identical rows, so the old one can be kept. */
export function sameListing(a: readonly FileNode[], b: readonly FileNode[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (
      left.name !== right.name ||
      left.path !== right.path ||
      left.relPath !== right.relPath ||
      left.kind !== right.kind ||
      left.size !== right.size ||
      left.isSymlink !== right.isSymlink ||
      left.hidden !== right.hidden
    ) {
      return false;
    }
  }
  return true;
}

/**
 * External changes collected between two refresh passes. `all` means the
 * changes cannot be narrowed down to folders.
 */
export interface PendingRefresh {
  all: boolean;
  paths: Set<string>;
}

export function createPendingRefresh(): PendingRefresh {
  return { all: false, paths: new Set() };
}

/**
 * Record one watcher batch. `paths` is undefined when the revision moved
 * without a fresh path list; like a list that may have been cut, that can
 * only be answered by re-reading every loaded folder.
 */
export function notePendingChange(pending: PendingRefresh, paths: readonly string[] | undefined): void {
  if (pending.all) return;
  if (!paths || paths.length === 0 || paths.length >= WATCH_PATH_CAP) {
    pending.all = true;
    pending.paths.clear();
    return;
  }
  for (const path of paths) pending.paths.add(path);
}

/** Folders to re-read for everything collected so far; resets `pending`. */
export function takePendingRefresh(pending: PendingRefresh, loaded: readonly string[]): string[] {
  const targets = pending.all ? [...loaded] : dirsToRefresh(pending.paths, loaded);
  pending.all = false;
  pending.paths.clear();
  return targets;
}

/**
 * Orders directory listings. Two listings of one folder can resolve out of
 * order (a slow read started before a fast one); a response is applied only
 * when it is newer than the last one applied for that folder. A failed read
 * claims nothing, so an older success that lands afterwards still applies.
 */
export interface ListingOrder {
  next(): number;
  accept(rel: string, ticket: number): boolean;
}

export function createListingOrder(): ListingOrder {
  let counter = 0;
  const applied = new Map<string, number>();
  return {
    next: () => {
      counter += 1;
      return counter;
    },
    accept(rel, ticket) {
      if (ticket <= (applied.get(rel) ?? 0)) return false;
      applied.set(rel, ticket);
      return true;
    },
  };
}
