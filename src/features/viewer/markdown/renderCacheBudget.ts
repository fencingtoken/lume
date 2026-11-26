/**
 * Eviction rules for the Markdown viewer's render cache (MarkdownViewer.tsx).
 * Each entry holds a sanitized DOM fragment, which costs far more than its
 * markup: a 200 KB document is ~27k elements and ~15 MB of DOM heap (measured
 * with CDP Memory.getDOMCounters / Runtime.getHeapUsage), against 1.3 MB as a
 * string. So the cache is bounded by element count, not only by entries.
 *
 * - All entries together stay within `maxElements`, least recently used
 *   going first; at most `maxEntries` entries (small documents).
 * - A large document (more than half the element budget) is kept only while
 *   it is the most recently used large one.
 * - The most recently used entry always stays, even when it alone is over
 *   budget, so reopening the document being read is still instant.
 *
 * Pure so the rules can be unit tested.
 */

export interface CacheLimits {
  maxEntries: number;
  maxElements: number;
}

export const RENDER_CACHE_LIMITS: CacheLimits = { maxEntries: 8, maxElements: 60_000 };

export interface SizedEntry {
  key: string;
  /** Elements in the cached fragment. */
  size: number;
}

/**
 * Keys to evict from `entries` (ordered least to most recently used) so the
 * rest fits `limits`.
 */
export function cacheEvictions(entries: readonly SizedEntry[], limits: CacheLimits = RENDER_CACHE_LIMITS): string[] {
  if (entries.length === 0) return [];
  const evicted = new Set<string>();
  const large = (entry: SizedEntry) => entry.size > limits.maxElements / 2;
  let newestLarge = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (large(entries[index])) {
      newestLarge = index;
      break;
    }
  }
  entries.forEach((entry, index) => {
    if (large(entry) && index !== newestLarge) evicted.add(entry.key);
  });
  let count = entries.length - evicted.size;
  let total = 0;
  for (const entry of entries) if (!evicted.has(entry.key)) total += entry.size;
  const last = entries.length - 1;
  for (let index = 0; index < last && (count > limits.maxEntries || total > limits.maxElements); index += 1) {
    const entry = entries[index];
    if (evicted.has(entry.key)) continue;
    evicted.add(entry.key);
    count -= 1;
    total -= entry.size;
  }
  return entries.filter((entry) => evicted.has(entry.key)).map((entry) => entry.key);
}
