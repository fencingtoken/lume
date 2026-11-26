// Page-side probe for the tree benchmarks, installed with page.addInitScript.
// Records React commits (through a DevTools-style hook), long tasks, long
// animation frames and per-frame timestamps, so the runner can measure one
// action from its trigger to the first frame where its effect is visible.
export function installProbe() {
  const bench = (window.__bench = { commits: [], longtasks: [], loaf: [], walk: false, run: null, firstRowAt: null, firstRowPaint: null });

  // Rendered = mounted, or flagged PerformedWork (1) this commit. Subtrees whose
  // child pointer is shared with the previous tree bailed out and are skipped.
  function walkTree(rootFiber) {
    const out = { fibersRendered: 0, fibersMounted: 0, byName: {} };
    const stack = [rootFiber];
    while (stack.length) {
      const fiber = stack.pop();
      const alt = fiber.alternate;
      if (typeof fiber.type === "function" && (!alt || (fiber.flags & 1) === 1)) {
        out.fibersRendered += 1;
        if (!alt) out.fibersMounted += 1;
        const name = fiber.type.displayName || fiber.type.name || "?";
        out.byName[name] = (out.byName[name] || 0) + 1;
      }
      if (alt && fiber.child === alt.child) continue;
      for (let child = fiber.child; child; child = child.sibling) stack.push(child);
    }
    return out;
  }

  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(),
    supportsFiber: true,
    isDisabled: false,
    checkDCE() {},
    inject(renderer) {
      const id = this.renderers.size + 1;
      this.renderers.set(id, renderer);
      return id;
    },
    onScheduleFiberRoot() {},
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id, root) {
      const t = performance.now();
      const record = { t, renderMs: root.current.actualDuration ?? null };
      if (bench.walk) {
        Object.assign(record, walkTree(root.current));
        record.walkMs = performance.now() - t;
      }
      bench.commits.push(record);
    },
  };

  const observe = (type, sink) => {
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) sink(entry);
      }).observe({ type, buffered: true });
    } catch {
      // unsupported entry type
    }
  };
  observe("longtask", (e) => bench.longtasks.push({ start: e.startTime, dur: e.duration }));
  observe("long-animation-frame", (e) =>
    bench.loaf.push({ start: e.startTime, dur: e.duration, blocking: e.blockingDuration, render: e.renderStart, layout: e.styleAndLayoutStart }),
  );

  // First tree row in the DOM, then the frame that painted it.
  const mo = new MutationObserver(() => {
    if (bench.firstRowAt !== null) return;
    if (!document.querySelector(".explorer-tree [data-rel]")) return;
    bench.firstRowAt = performance.now();
    mo.disconnect();
    // rAF timestamps are the frame's vsync time and lag behind a long task; read the clock instead.
    requestAnimationFrame(() => requestAnimationFrame(() => (bench.firstRowPaint = performance.now())));
  });
  mo.observe(document, { childList: true, subtree: true });

  // One measured run: frames are sampled until stop(); doneAt is the first
  // frame on which cond() holds after the trigger (pointerdown or trigger()).
  window.__benchStart = (condSource) => {
    const cond = new Function("return (" + condSource + ")");
    const run = (bench.run = { t0: null, doneAt: null, frames: [], stopped: false, commitFrom: bench.commits.length });
    window.addEventListener("pointerdown", () => run.t0 ?? (run.t0 = performance.now()), { capture: true, once: true });
    const tick = (ts) => {
      if (run.stopped) return;
      run.frames.push(ts);
      if (run.t0 !== null && run.doneAt === null) {
        try {
          if (cond()) run.doneAt = performance.now();
        } catch {
          // not ready yet
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  window.__benchTrigger = (fn) => {
    bench.run.t0 = performance.now();
    return fn();
  };
}
