/**
 * Short-lived TTL cache with in-flight de-duplication for navigation prefetch
 * (see filePrefetch.ts). Framework- and IPC-free so it can be unit-tested.
 *
 * Values that nobody consumes (a hovered search hit that is never opened) must
 * not pile up for the whole session: every store prunes expired entries and
 * evicts the oldest ones beyond `maxEntries`.
 */
export interface PrefetchCacheOptions {
  /** How long a loaded value may be served or handed over, in ms. */
  ttlMs: number;
  /** Upper bound on retained values; the oldest are evicted first. */
  maxEntries: number;
  /** Clock override for tests. */
  now?: () => number;
}

export interface PrefetchCache<T> {
  /** Serve a fresh cached value, join the running load for `key`, or start one. */
  load(key: string, loader: () => Promise<T>): Promise<T>;
  /** Remove and return a fresh value: a one-shot hand-over to the consumer. */
  take(key: string): T | null;
  /**
   * Forget cached values and running loads whose key matches. A load that was
   * already running still resolves for its caller but is not cached, because it
   * may have read the bytes from before the change.
   */
  invalidate(match: (key: string) => boolean): void;
  /** Number of retained values. */
  readonly size: number;
}

export function createPrefetchCache<T>({
  ttlMs,
  maxEntries,
  now = Date.now,
}: PrefetchCacheOptions): PrefetchCache<T> {
  const values = new Map<string, { value: T; at: number }>();
  const inFlight = new Map<string, Promise<T>>();

  const isFresh = (at: number) => now() - at < ttlMs;

  const store = (key: string, value: T) => {
    // Re-inserting moves the key to the end, so eviction drops the oldest.
    values.delete(key);
    values.set(key, { value, at: now() });
    for (const [existing, entry] of values) {
      if (!isFresh(entry.at)) values.delete(existing);
    }
    while (values.size > maxEntries) {
      const oldest = values.keys().next().value;
      if (oldest === undefined) break;
      values.delete(oldest);
    }
  };

  return {
    load(key, loader) {
      const cached = values.get(key);
      if (cached && isFresh(cached.at)) return Promise.resolve(cached.value);
      const running = inFlight.get(key);
      if (running) return running;
      const request = loader().then(
        (value) => {
          if (inFlight.get(key) === request) {
            inFlight.delete(key);
            store(key, value);
          }
          return value;
        },
        (error: unknown) => {
          if (inFlight.get(key) === request) inFlight.delete(key);
          throw error;
        },
      );
      inFlight.set(key, request);
      return request;
    },
    take(key) {
      const entry = values.get(key);
      values.delete(key);
      return entry && isFresh(entry.at) ? entry.value : null;
    },
    invalidate(match) {
      for (const key of Array.from(values.keys())) {
        if (match(key)) values.delete(key);
      }
      for (const key of Array.from(inFlight.keys())) {
        if (match(key)) inFlight.delete(key);
      }
    },
    get size() {
      return values.size;
    },
  };
}
