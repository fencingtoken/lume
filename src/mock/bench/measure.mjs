// Node-side helpers for run-bench.mjs: one measured action, frame and long
// task stats, CDP memory/DOM metrics and virtualization-agnostic tree driving.
export const TREE = ".explorer-tree";
export const sel = (rel) => TREE + ' [data-rel="' + rel + '"]';

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

export function frameStats(frames, from, to) {
  const ts = frames.filter((t) => t >= from - 20 && t <= to);
  const deltas = [];
  for (let i = 1; i < ts.length; i += 1) deltas.push(ts[i] - ts[i - 1]);
  const sorted = [...deltas].sort((a, b) => a - b);
  return {
    frames: deltas.length,
    maxMs: r1(sorted[sorted.length - 1] ?? 0),
    p95Ms: r1(pct(sorted, 0.95)),
    over50: deltas.filter((d) => d >= 50).length,
    dropped: deltas.reduce((sum, d) => sum + Math.max(0, Math.round(d / 16.7) - 1), 0),
    fps: deltas.length ? r1((1000 * deltas.length) / (ts[ts.length - 1] - ts[0])) : null,
  };
}

// Starts a run, performs action(), waits until cond holds on a frame, lets the
// page settle for settleMs, then returns timing for the window [t0, done+settle].
export async function measure(page, { cond, action, settleMs = 400, timeout = 60000 }) {
  await page.evaluate((src) => window.__benchStart(src), cond);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await action();
  await page.waitForFunction(() => window.__bench.run.doneAt !== null, null, { timeout, polling: 50 });
  await page.waitForTimeout(settleMs);
  return page.evaluate(() => {
    const b = window.__bench;
    const run = b.run;
    run.stopped = true;
    const end = run.doneAt + 0;
    const until = performance.now();
    const commits = b.commits.slice(run.commitFrom).filter((c) => c.t >= run.t0);
    const lt = b.longtasks.filter((x) => x.start + x.dur >= run.t0 && x.start <= until);
    const loaf = b.loaf.filter((x) => x.start + x.dur >= run.t0 && x.start <= until);
    return { t0: run.t0, readyMs: end - run.t0, until, frames: run.frames, commits, lt, loaf };
  });
}

export function summarize(raw) {
  const commits = raw.commits;
  const sum = (list, key) => list.reduce((s, x) => s + (x[key] ?? 0), 0);
  const out = {
    readyMs: r1(raw.readyMs),
    frame: frameStats(raw.frames, raw.t0, raw.until),
    longTasks: raw.lt.length,
    longTaskMs: r1(sum(raw.lt, "dur")),
    maxLongTaskMs: r1(Math.max(0, ...raw.lt.map((x) => x.dur))),
    loafMaxMs: r1(Math.max(0, ...raw.loaf.map((x) => x.dur))),
    loafBlockingMs: r1(sum(raw.loaf, "blocking")),
    // Style, layout and paint share of long animation frames (from styleAndLayoutStart).
    loafRenderMs: r1(raw.loaf.reduce((s, x) => s + (x.layout ? x.start + x.dur - x.layout : 0), 0)),
    commits: commits.length,
    renderMs: r1(sum(commits, "renderMs")),
    maxRenderMs: r1(Math.max(0, ...commits.map((c) => c.renderMs ?? 0))),
  };
  if (commits.some((c) => c.byName)) {
    const byName = {};
    for (const c of commits) for (const [k, v] of Object.entries(c.byName ?? {})) byName[k] = (byName[k] ?? 0) + v;
    out.fibersRendered = sum(commits, "fibersRendered");
    out.rowRenders = Object.entries(byName)
      .filter(([k]) => /Row/.test(k))
      .reduce((acc, [k, v]) => ({ ...acc, [k]: v }), {});
    out.topRendered = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 6);
    out.walkMs = r1(sum(commits, "walkMs"));
  }
  return out;
}

export function median(list, pick) {
  const values = list.map(pick).filter((v) => typeof v === "number").sort((a, b) => a - b);
  return values.length ? values[Math.floor(values.length / 2)] : null;
}

export async function domStats(page, cdp) {
  await cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = await cdp.send("Performance.getMetrics");
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  const dom = await page.evaluate((tree) => ({
    elements: document.getElementsByTagName("*").length,
    treeElements: document.querySelector(tree)?.getElementsByTagName("*").length ?? 0,
    rows: document.querySelectorAll(tree + " .explorer-row").length,
  }), TREE);
  return { heapMB: r1(m.JSHeapUsedSize / 1048576), nodes: m.Nodes, listeners: m.JSEventListeners, ...dom };
}

// Scroll container of the tree (first scrollable ancestor, or the tree itself).
export const SCROLLER = `(() => {
  for (let el = document.querySelector(".explorer-tree"); el; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight) return el;
  }
  return document.querySelector(".explorer-tree");
})()`;

// Expands ancestors through the store and brings rel's row into the viewport,
// scrolling page by page when rows are virtualized.
export async function reveal(page, rels, target) {
  await page.evaluate(async ({ rels, target, scroller }) => {
    const useAppStore = window.__store;
    const key = "/Users/demo/atlas";
    const current = useAppStore.getState().expanded[key] ?? [];
    useAppStore.getState().setExpanded(key, Array.from(new Set([...current, ...rels])));
    const q = '.explorer-tree [data-rel="' + target + '"]';
    const deadline = performance.now() + 20000;
    const el = () => document.querySelector(q);
    const sc = new Function("return " + scroller)();
    sc.scrollTop = 0;
    while (performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 60));
      const row = el();
      if (row) {
        row.scrollIntoView({ block: "center" });
        await new Promise((r) => setTimeout(r, 60));
        return;
      }
      // Virtualized rows exist only near the viewport: sweep down, and start
      // over from the top when the end is reached before listings arrived.
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2) sc.scrollTop = 0;
      else sc.scrollTop += sc.clientHeight * 0.8;
    }
    throw new Error("reveal timed out: " + target);
  }, { rels, target, scroller: SCROLLER });
}
// Records a CDP screencast while action() runs and writes the frames as
// <dir>/NNN.jpg (a frame strip to look at, not a measurement).
export async function strip(cdp, dir, action, { maxWidth = 900 } = {}) {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const frames = [];
  const onFrame = (frame) => {
    frames.push(frame);
    cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
  };
  cdp.on("Page.screencastFrame", onFrame);
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth, everyNthFrame: 1 });
  await action();
  await cdp.send("Page.stopScreencast");
  cdp.off("Page.screencastFrame", onFrame);
  frames.forEach((frame, i) => writeFileSync(dir + "/" + String(i).padStart(3, "0") + ".jpg", Buffer.from(frame.data, "base64")));
  return frames.length;
}
