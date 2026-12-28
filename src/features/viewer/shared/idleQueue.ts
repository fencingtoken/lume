/**
 * Runs background tasks one per idle slice, with a minimum gap between tasks.
 *
 * Warming a batch of chunks in a single idle callback still bursts every request
 * and module evaluation at once. Spreading one task per slice lets the browser
 * paint, respond to input and finish its startup work between chunks.
 */
export interface IdleBatchOptions {
  /** Delay before the first task (default 1500 ms). */
  delayMs?: number;
  /** Minimum gap between task starts (default 100 ms). */
  gapMs?: number;
  /** requestIdleCallback timeout so work still progresses on a busy page. */
  idleTimeoutMs?: number;
  /** Re-check interval while canRun() is false. */
  pausedRetryMs?: number;
  /** Return false to pause (document hidden, data saver). */
  canRun?: () => boolean;
  /** Called once after the last task starts. */
  onDone?: () => void;
}

export interface IdleBatchRunner {
  /** Push the next task back by `delayMs` (defaults to the initial delay). */
  pause(delayMs?: number): void;
  stop(): void;
  /** Number of tasks started so far. */
  readonly started: number;
}

interface IdleScope {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
}

export function runIdleBatches(
  tasks: ReadonlyArray<() => void>,
  options: IdleBatchOptions = {},
): IdleBatchRunner {
  const delayMs = options.delayMs ?? 1500;
  const gapMs = options.gapMs ?? 100;
  const idleTimeoutMs = options.idleTimeoutMs ?? 2000;
  const pausedRetryMs = options.pausedRetryMs ?? 1000;
  const canRun = options.canRun ?? (() => true);
  const scope = globalThis as IdleScope;
  let index = 0;
  let stopped = false;
  let done = false;
  // Bumped whenever the next task is scheduled; a task that pauses the queue
  // (or an activity listener doing so) invalidates the gap scheduled after it.
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelIdle: (() => void) | null = null;

  const finish = () => {
    if (done) return;
    done = true;
    options.onDone?.();
  };
  const clearPending = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    cancelIdle?.();
    cancelIdle = null;
  };
  const schedule = (delay: number) => {
    if (stopped) return;
    if (index >= tasks.length) {
      finish();
      return;
    }
    clearPending();
    epoch += 1;
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, Math.max(0, delay));
  };
  const runOne = () => {
    cancelIdle = null;
    if (stopped || index >= tasks.length) return;
    if (!canRun()) {
      schedule(pausedRetryMs);
      return;
    }
    const runEpoch = epoch;
    const task = tasks[index];
    index += 1;
    try {
      task();
    } catch {
      // Warming is best-effort: a mounting viewer requests its own chunk.
    }
    if (stopped) return;
    if (index >= tasks.length) {
      finish();
      return;
    }
    if (epoch === runEpoch) schedule(gapMs);
  };
  const pump = () => {
    if (stopped) return;
    if (index >= tasks.length) {
      finish();
      return;
    }
    if (!canRun()) {
      schedule(pausedRetryMs);
      return;
    }
    if (typeof scope.requestIdleCallback === "function") {
      let fired = false;
      const handle = scope.requestIdleCallback(() => {
        fired = true;
        runOne();
      }, { timeout: idleTimeoutMs });
      cancelIdle = () => {
        if (!fired) scope.cancelIdleCallback?.(handle);
      };
    } else {
      const handle = setTimeout(() => {
        cancelIdle = null;
        runOne();
      }, 0);
      cancelIdle = () => clearTimeout(handle);
    }
  };

  if (tasks.length === 0) finish();
  else schedule(delayMs);

  return {
    pause(delay = delayMs) {
      if (!stopped) schedule(delay);
    },
    stop() {
      stopped = true;
      clearPending();
    },
    get started() {
      return index;
    },
  };
}
