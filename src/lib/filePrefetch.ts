import type { FileContent } from "@/types";
import { api } from "./ipc";
import { changedPathMatcher, isWithin } from "./path";
import { createPrefetchCache } from "./prefetchCache";
import { WATCH_PATH_CAP } from "./watcherLimits";

/**
 * One-shot prefetch cache for navigation surfaces (search results, quick open).
 *
 * A search click should not unmount the current reader and then wait for IPC to
 * load the next file, which shows a blank frame. The hit is prefetched first;
 * the viewer consumes the cached payload on mount and renders without waiting.
 * Hover warm-ups that are never opened expire and are evicted (see
 * prefetchCache.ts), so the cache stays a handful of recent files.
 */
const cache = createPrefetchCache<FileContent>({ ttlMs: 8000, maxEntries: 8 });

export function prefetchFile(path: string): Promise<FileContent> {
  return cache.load(path, () => api.readFile(path));
}

/** Consume a prefetched payload once; the viewer then owns it. */
export function takePrefetchedFile(path: string): FileContent | null {
  return cache.take(path);
}

/**
 * Forget prefetched bytes for `path` (a file, or a folder and everything in it)
 * after it was written, renamed or deleted. A viewer that remounts to reload
 * must read the disk, never the payload fetched before the change.
 */
export function invalidatePrefetchedFile(path: string): void {
  cache.invalidate((key) => isWithin(path, key));
}

/**
 * Forget prefetched bytes touched by one watcher batch (root-relative paths).
 * A batch at the watcher cap may have dropped paths, so it clears everything.
 */
export function invalidatePrefetchedPaths(relPaths: readonly string[]): void {
  if (relPaths.length >= WATCH_PATH_CAP) {
    cache.invalidate(() => true);
    return;
  }
  cache.invalidate(changedPathMatcher(relPaths));
}
