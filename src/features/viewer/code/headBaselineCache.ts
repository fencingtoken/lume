/**
 * HEAD baselines of the live Git gutter.
 *
 * The gutter diffs the editor document against the file's HEAD version. A
 * commit's tree never changes, so the HEAD text of (root, HEAD commit id,
 * path) is fixed for good: an entry needs no invalidation, only eviction. A
 * commit, branch switch or reset moves HEAD to another id and therefore to
 * other keys; staging, a stash or a worktree edit leave HEAD alone and keep
 * every entry valid. Keys always use the id the native command reported for
 * the text, never the renderer's guess, so a stale store cannot file a text
 * under the wrong commit.
 *
 * Entries are bounded by count and by an estimate of their size; the least
 * recently used go first.
 */

export interface SizedLruLimits {
  maxEntries: number;
  /** Sum of the sizes given to set(); one entry above it is not stored. */
  maxBytes: number;
}

export interface SizedLru<V> {
  get(key: string): V | undefined;
  set(key: string, value: V, bytes: number): void;
  clear(): void;
  readonly entries: number;
  readonly bytes: number;
}

export function createSizedLru<V>(limits: SizedLruLimits): SizedLru<V> {
  // Map iteration order is insertion order: re-inserting on a hit makes the
  // first key the least recently used one.
  const map = new Map<string, { value: V; bytes: number }>();
  let total = 0;
  const drop = (key: string) => {
    const entry = map.get(key);
    if (!entry) return;
    map.delete(key);
    total -= entry.bytes;
  };
  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      map.delete(key);
      map.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes) {
      drop(key);
      if (bytes > limits.maxBytes || limits.maxEntries <= 0) return;
      map.set(key, { value, bytes });
      total += bytes;
      while (map.size > limits.maxEntries || total > limits.maxBytes) {
        const oldest = map.keys().next().value as string;
        drop(oldest);
      }
    },
    clear() {
      map.clear();
      total = 0;
    },
    get entries() {
      return map.size;
    },
    get bytes() {
      return total;
    },
  };
}

/** Cache key, or null for an unborn HEAD (no commit id to pin the text to). */
export function headBaselineKey(rootPath: string, head: string, relPath: string): string | null {
  if (!head) return null;
  return rootPath + "\u0000" + head + "\u0000" + relPath;
}

/** A HEAD side is at most 1.5 MiB of text; this keeps a handful of large files. */
export const HEAD_BASELINE_LIMITS: SizedLruLimits = { maxEntries: 48, maxBytes: 8 * 1024 * 1024 };

/** Rough UTF-16 footprint of a cached text, plus the entry itself. */
export function baselineBytes(textLength: number): number {
  return 64 + textLength * 2;
}
