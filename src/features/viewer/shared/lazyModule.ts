/**
 * A memoized dynamic import that can also be read synchronously once it has
 * settled. Split-out viewers mount through it: a chunk that already finished
 * loading renders on the first frame, and a failed request (a restarted dev
 * server, a stale chunk name) can be retried instead of being cached forever.
 */
export interface ModuleLoader<T> {
  /** The loaded value, or null while the import is pending or after a failure. */
  peek(): T | null;
  /** Starts the import once; concurrent callers share one promise. */
  load(): Promise<T>;
}

export function createModuleLoader<T>(importer: () => Promise<T>): ModuleLoader<T> {
  let value: T | null = null;
  let pending: Promise<T> | null = null;
  return {
    peek: () => value,
    load() {
      if (!pending) {
        pending = importer().then(
          (result) => {
            value = result;
            return result;
          },
          (error: unknown) => {
            pending = null;
            throw error;
          },
        );
      }
      return pending;
    },
  };
}

interface IdleScope {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
}

/**
 * Runs `task` once the main thread is idle, and after `timeout` ms at the
 * latest. WebKit only recently shipped requestIdleCallback, so older systems
 * fall back to a plain timer. Returns a cancel function.
 */
export function whenIdle(task: () => void, timeout = 2000): () => void {
  const scope = globalThis as IdleScope;
  if (typeof scope.requestIdleCallback === "function") {
    const handle = scope.requestIdleCallback(task, { timeout });
    return () => scope.cancelIdleCallback?.(handle);
  }
  const timer = setTimeout(task, Math.min(timeout, 1200));
  return () => clearTimeout(timer);
}
