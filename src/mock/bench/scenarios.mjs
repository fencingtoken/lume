// Tree benchmark scenarios. Each takes a ctx { browser, base, out, log } and
// returns plain JSON. Driving is virtualization-agnostic: completion is read
// from the store, aria-expanded and the scroll height, never a row count.
import { domStats, measure, median, reveal, sel, strip, summarize, SCROLLER } from "./measure.mjs";
import { installProbe } from "./probe.mjs";

export const WS = "/Users/demo/atlas";

export async function openPage(ctx, fixture) {
  const context = await ctx.browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.on("pageerror", (error) => ctx.log("pageerror " + String(error).split("\n")[0]));
  await page.addInitScript(installProbe);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  await page.goto(ctx.base + "/?bench=" + fixture + "&lang=en", { waitUntil: "load" });
  await page.waitForSelector(".explorer-tree [data-rel]", { timeout: 30000, state: "attached" });
  await page.waitForFunction(() => window.__bench.firstRowPaint !== null);
  // Import the module instance the app loaded: after an HMR update Vite serves
  // it as appStore.ts?t=..., and the bare URL would be a second, idle store.
  await page.evaluate(async () => {
    const loaded = (path) => performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname + new URL(e.name).search).find((n) => n.startsWith(path)) ?? path;
    window.__store = (await import(loaded("/src/store/appStore.ts"))).useAppStore;
    window.__mock = await import(loaded("/src/mock/index.ts"));
  });
  // The ?bench fast listing must match the generic mock listing (reached with a
  // trailing slash on the root), so before/after numbers stay comparable.
  const mismatch = await page.evaluate(async (ws) => {
    const ignore = window.__store.getState().settings.ignorePatterns;
    const list = (root, relPath) => window.__mock.mockInvoke("fs_list_dir", { workspacePath: root, relPath, ignore, showIgnored: false });
    const top = await list(ws, "");
    for (const relPath of ["", ...top.filter((n) => n.kind === "dir").slice(0, 3).map((n) => n.relPath)]) {
      if (JSON.stringify(await list(ws, relPath)) !== JSON.stringify(await list(ws + "/", relPath))) return relPath || "(root)";
    }
    return null;
  }, WS);
  if (mismatch !== null) throw new Error("bench listing differs from the mock listing at " + mismatch);
  await page.waitForTimeout(500);
  return { context, page, cdp };
}

const settle = (page) =>
  page.evaluate(() =>
    Promise.race([
      Promise.all(document.getAnimations().filter((a) => Number.isFinite(a.effect?.getComputedTiming?.().endTime)).map((a) => a.finished.catch(() => {}))),
      new Promise((r) => setTimeout(r, 1500)),
    ]).then(() => new Promise((r) => setTimeout(r, 250))),
  );

export async function openTimes(ctx, fixture, reps = 3) {
  const runs = [];
  for (let i = 0; i < reps; i += 1) {
    const { context, page, cdp } = await openPage(ctx, fixture);
    const t = await page.evaluate(() => ({ firstRowAt: window.__bench.firstRowAt, firstRowPaint: window.__bench.firstRowPaint }));
    runs.push({ ...t, ...(i === 0 ? await domStats(page, cdp) : {}) });
    await context.close();
  }
  return { firstRowPaintMs: median(runs, (r) => r.firstRowPaint), firstRowAtMs: median(runs, (r) => r.firstRowAt), runs };
}

// Expand then collapse one big folder, reps times, after revealing it.
export async function toggleFolder(ctx, fixture, ancestors, folder, { reps = 3, settings } = {}) {
  const { context, page, cdp } = await openPage(ctx, fixture);
  if (settings) {
    await page.evaluate((patch) => window.__store.getState().updateSettings(patch), settings);
    await page.waitForTimeout(800);
  }
  await reveal(page, ancestors, folder);
  await settle(page);
  const open = sel(folder) + '[aria-expanded="true"]';
  const child = '.explorer-tree [data-rel^="' + folder + '/"]';
  const expand = [];
  const collapse = [];
  let mounted = null;
  for (let i = 0; i < reps; i += 1) {
    const click = () => page.locator(sel(folder) + " .explorer-name").click();
    expand.push(summarize(await measure(page, { cond: "document.querySelector('" + open + "') && document.querySelector('" + child + "')", action: click })));
    await settle(page);
    if (i === 0) mounted = await domStats(page, cdp);
    collapse.push(summarize(await measure(page, { cond: "!document.querySelector('" + open + "') && !document.querySelector('" + child + "')", action: click })));
    await settle(page);
  }
  const name = folder.split("/").pop();
  const stripFrames = await strip(cdp, ctx.out + "/" + name + "-toggle-strip", async () => {
    await page.locator(sel(folder) + " .explorer-name").click();
    await page.waitForTimeout(800);
    await page.locator(sel(folder) + " .explorer-name").click();
    await page.waitForTimeout(800);
  });
  await context.close();
  const pick = (list) => ({
    readyMs: median(list, (r) => r.readyMs),
    maxFrameMs: median(list, (r) => r.frame.maxMs),
    longTaskMs: median(list, (r) => r.longTaskMs),
    maxLongTaskMs: median(list, (r) => r.maxLongTaskMs),
    renderMs: median(list, (r) => r.renderMs),
    dropped: median(list, (r) => r.frame.dropped),
  });
  return { folder, expand: pick(expand), collapse: pick(collapse), mounted, stripFrames, runs: { expand, collapse } };
}

const flagCond = "window.__benchFlag === 1";

// Expand All on a fixture, then (same page, thousands of rows open) scroll,
// git-status refresh, fs-change and memory. Returns one object.
export async function expandAllSuite(ctx, fixture) {
  const { context, page, cdp } = await openPage(ctx, fixture);
  const rowH = await page.evaluate(() => document.querySelector(".explorer-tree .explorer-row[data-rel]").getBoundingClientRect().height);
  const before = await domStats(page, cdp);
  // Done = scroll height and expanded count unchanged for 1.5s; ready is the
  // last frame on which either still changed.
  const cond =
    "(() => { const s = (window.__ea ??= { h: -1, n: -1, at: 0 }); const h = (" + SCROLLER + ").scrollHeight;" +
    " const n = (window.__store.getState().expanded['" + WS + "'] ?? []).length;" +
    " if (h !== s.h || n !== s.n) { s.h = h; s.n = n; s.at = performance.now(); return false; }" +
    " return n > 1 && performance.now() - s.at > 1500; })()";
  const rawAll = await measure(page, { cond, action: () => page.evaluate(() => window.__benchTrigger(() => window.__store.getState().requestExpandAll())), settleMs: 300, timeout: 180000 });
  const ea = await page.evaluate(() => window.__ea);
  const expandAll = { ...summarize({ ...rawAll, readyMs: ea.at - rawAll.t0, until: ea.at + 300 }), dirsExpanded: ea.n, rowsTotal: Math.round(ea.h / rowH) };
  await settle(page);
  const expanded = await domStats(page, cdp);
  await page.screenshot({ path: ctx.out + "/" + fixture + "-expanded.png" });

  const scroll = await scrollRuns(ctx, page, cdp, fixture);
  const git = await gitRuns(page, fixture);
  const fs = await fsRuns(page, fixture);
  const mockTax = await page.evaluate(async (ws) => {
    const { mockInvoke } = window.__mock;
    const dirs = window.__store.getState().expanded[ws] ?? [];
    let sync = 0;
    for (const relPath of ["", ...dirs]) {
      const t = performance.now();
      const p = mockInvoke("fs_list_dir", { workspacePath: ws, relPath, ignore: window.__store.getState().settings.ignorePatterns, showIgnored: false });
      sync += performance.now() - t;
      await p;
    }
    return { listings: dirs.length + 1, syncMs: Math.round(sync), perListingMs: Math.round((sync / (dirs.length + 1)) * 10) / 10 };
  }, WS);
  // Reopen with the whole tree expanded (session restore): first row painted,
  // and time until the scroll height is final.
  await page.waitForTimeout(1500);
  const fullHeight = await page.evaluate((s) => new Function("return " + s)().scrollHeight, SCROLLER);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => window.__bench.firstRowPaint !== null, null, { timeout: 60000 });
  const restoredAt = await page.waitForFunction(
    ({ s, h }) => (new Function("return " + s)()?.scrollHeight >= h - 60 ? performance.now() : false),
    { s: SCROLLER, h: fullHeight },
    { timeout: 120000, polling: 50 },
  ).then((handle) => handle.jsonValue()).catch(() => null);
  const restore = await page.evaluate((at) => {
    const b = window.__bench;
    return { firstRowPaintMs: Math.round(b.firstRowPaint), fullTreeMs: at && Math.round(at), longTaskMs: Math.round(b.longtasks.reduce((s, l) => s + l.dur, 0)), maxLongTaskMs: Math.round(Math.max(0, ...b.longtasks.map((l) => l.dur))) };
  }, restoredAt);
  await context.close();
  return { fixture, rowH, restore, before, expandAll, expanded, scroll, git, fs, mockTax };
}

async function scrollRuns(ctx, page, cdp, fixture) {
  const box = await page.locator(".explorer-tree").boundingBox();
  const x = box.x + box.width / 2;
  const y = Math.min(box.y + 300, 600);
  await page.mouse.move(x, y);
  const sample = (probe) =>
    page.evaluate(({ scroller, probe }) => {
      const sc = new Function("return " + scroller)();
      const s = (window.__scrollSample = { frames: [], blank: 0, t0: performance.now(), stop: false, top0: sc.scrollTop });
      const r = sc.getBoundingClientRect();
      const probes = [0.15, 0.5, 0.85].map((f) => [r.left + r.width * 0.3, r.top + r.height * f]);
      const tick = (ts) => {
        if (s.stop) return;
        s.frames.push(ts);
        // Hit tests force layout (~8 ms/frame on 11k rows), so only the blank run probes.
        if (probe) for (const [px, py] of probes) if (!document.elementFromPoint(px, py)?.closest(".explorer-row")) s.blank += 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, { scroller: SCROLLER, probe });
  const finish = () =>
    page.evaluate((scroller) => {
      const s = window.__scrollSample;
      s.stop = true;
      const b = window.__bench;
      const lt = b.longtasks.filter((l) => l.start >= s.t0);
      const loaf = b.loaf.filter((l) => l.start >= s.t0);
      const sc = new Function("return " + scroller)();
      return { t0: s.t0, until: performance.now(), frames: s.frames, blankProbes: s.blank, lt, loaf, commits: b.commits.filter((c) => c.t >= s.t0), travelled: sc.scrollTop - s.top0 };
    }, SCROLLER);
  const jumpFrames = (n) =>
    page.evaluate(
      ({ scroller, n }) =>
        new Promise((done) => {
          const sc = new Function("return " + scroller)();
          let left = n;
          const step = () => {
            sc.scrollTop += sc.clientHeight;
            if ((left -= 1) > 0) requestAnimationFrame(step);
            else setTimeout(done, 200);
          };
          requestAnimationFrame(step);
        }),
      { scroller: SCROLLER, n },
    );
  const top = () => page.evaluate((scroller) => (new Function("return " + scroller)().scrollTop = 0), SCROLLER).then(() => page.waitForTimeout(300));
  const result = {};
  // Wheel: 150 notches of 100px at ~60 Hz (a long trackpad/wheel scroll).
  await top();
  await sample(false);
  for (let i = 0; i < 150; i += 1) {
    await page.mouse.wheel(0, 100);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(200);
  const wheel = await finish();
  result.wheel = { ...summarize(wheel), travelled: Math.round(wheel.travelled) };
  // Jump: one viewport per frame for 120 frames (scrollbar drag / fling).
  await top();
  await sample(false);
  await jumpFrames(120);
  const jump = await finish();
  result.jump = { ...summarize(jump), travelled: Math.round(jump.travelled) };
  // Blank check: 60 jumps with 3 hit-test probes per frame (rows under the probes?).
  await top();
  await sample(true);
  await jumpFrames(60);
  const blank = await finish();
  result.blank = { probes: blank.frames.length * 3, blankProbes: blank.blankProbes, fps: summarize(blank).frame.fps };
  // Frame strip of a short wheel scroll.
  await top();
  result.stripFrames = await strip(cdp, ctx.out + "/" + fixture + "-scroll-strip", async () => {
    for (let i = 0; i < 20; i += 1) {
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(300);
  });
  await page.screenshot({ path: ctx.out + "/" + fixture + "-scrolled.png" });
  return result;
}

// Git-status refresh with every row open: a no-op refresh (same entries) and
// 300 changed entries landing at once, then cleared. Each runs once for wall
// time (fiber walk off) and once with the walk on for render counts.
async function gitRuns(page, fixture) {
  const files = await page.evaluate(async (name) => (await (await fetch("/src/mock/bench/fixtures/" + name + ".json")).json()).files, fixture);
  const pickSet = (offset) => {
    const step = Math.max(1, Math.floor(files.length / 300));
    const out = [];
    for (let i = offset; i < files.length && out.length < 300; i += step) {
      out.push({ path: WS + "/" + files[i], relPath: files[i], status: ["modified", "untracked", "added"][out.length % 3], staged: out.length % 5 === 0 });
    }
    return out;
  };
  const sets = [pickSet(0), pickSet(1)];
  const runOne = async (walk, trigger, arg) => {
    await page.evaluate((w) => ((window.__bench.walk = w), (window.__benchFlag = 0)), walk);
    const raw = await measure(page, { cond: flagCond, action: () => page.evaluate(trigger, arg), settleMs: 500 });
    await page.evaluate(() => (window.__bench.walk = false));
    return summarize(raw);
  };
  const refresh = () => window.__benchTrigger(() => window.__store.getState().refreshGit().then(() => (window.__benchFlag = 1)));
  const inject = ({ ws, entries }) =>
    window.__benchTrigger(() => {
      window.__store.setState((s) => ({ gitStatus: { ...s.gitStatus, [ws]: entries } }));
      queueMicrotask(() => (window.__benchFlag = 1));
    });
  const original = await page.evaluate((ws) => window.__store.getState().gitStatus[ws] ?? [], WS);
  const out = {};
  out.noopRefresh = await runOne(false, refresh);
  out.noopRefreshCounted = await runOne(true, refresh);
  out.inject300 = await runOne(false, inject, { ws: WS, entries: sets[0] });
  out.inject300Counted = await runOne(true, inject, { ws: WS, entries: sets[1] });
  out.restore = await runOne(false, inject, { ws: WS, entries: original });
  return out;
}

// External change batches while every row is open: one modified file in a
// big folder, then 50 files across 50 folders. The window is 800ms because
// the effect (a re-listing and a git refresh) has nothing visible to wait for.
async function fsRuns(page, fixture) {
  const dirs = await page.evaluate((ws) => window.__store.getState().expanded[ws] ?? [], WS);
  const files = await page.evaluate(async (name) => (await (await fetch("/src/mock/bench/fixtures/" + name + ".json")).json()).files, fixture);
  const single = [files.find((f) => f === "runtime/proc.go") ?? files[Math.floor(files.length / 2)]];
  const batch = dirs.slice(0, 50).map((dir) => dir + "/__bench-touch");
  const runOne = async (walk, paths, kind) => {
    await page.evaluate((w) => (window.__bench.walk = w), walk);
    const raw = await measure(page, {
      cond: "performance.now() - window.__bench.run.t0 > 800",
      action: () =>
        page.evaluate(({ ws, paths, kind }) => window.__benchTrigger(() => window.dispatchEvent(new CustomEvent("lume:fs-change", { detail: { workspace: ws, paths, kind } }))), { ws: WS, paths, kind }),
      settleMs: 100,
    });
    await page.evaluate(() => (window.__bench.walk = false));
    return summarize(raw);
  };
  // A file created then deleted in the biggest open folder: the re-listing differs.
  const big = single[0].includes("/") ? single[0].slice(0, single[0].lastIndexOf("/")) : "";
  const created = big + "/zz_bench_created.go";
  const changed = async (walk, op) => {
    await page.evaluate(({ op, rel }) => window.__lumeBenchFs[op](rel), { op, rel: created });
    return runOne(walk, [created], op === "add" ? "modified" : "deleted");
  };
  return {
    created: { path: created, wall: await changed(false, "add"), removedWall: await changed(false, "remove"), counted: await changed(true, "add"), removedCounted: await changed(true, "remove") },
    single: { paths: single, wall: await runOne(false, single, "modified"), counted: await runOne(true, single, "modified") },
    batch50: { wall: await runOne(false, batch, "mixed"), counted: await runOne(true, batch, "mixed") },
  };
}