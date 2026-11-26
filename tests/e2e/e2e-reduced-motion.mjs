// Reduced-motion coverage (docs/MOTION.md, "Reduced motion").
//
// Drives every animated surface three times: motion on (control), the in-app
// reduceMotion setting, and the OS prefers-reduced-motion query. A per-frame
// recorder collects every animation in document.getAnimations() (CSS,
// transitions, WAAPI, view transitions) whose duration is over 1ms or that
// loops. With motion on, every surface must record at least one animation
// (otherwise the reduced passes prove nothing for it); with reduced motion the
// set must be empty. The three passes run in parallel, one context each.
//
// Run: LUME_URL=http://127.0.0.1:5183 node tests/e2e/e2e-reduced-motion.mjs
import fs from "node:fs";
import { appStore, baseUrl, frames, getBrowser, gotoApp, quiet, shotsEnabled } from "./harness.mjs";

const outDir = process.env.LUME_REDUCED_OUT ?? ".screenshots/reduced-motion";
if (shotsEnabled) fs.mkdirSync(outDir, { recursive: true });
const browser = await getBrowser();
const ATLAS = "/Users/demo/atlas";

async function startRecorder(page) {
  await page.evaluate(() => {
    const seen = new Map();
    const describe = (a) => {
      const t = a.effect?.getComputedTiming?.() ?? {};
      const target = a.effect?.target;
      const name = a.animationName ?? a.transitionProperty ?? a.id ?? "waapi";
      const where = (target?.className?.baseVal ?? target?.className ?? target?.nodeName ?? "?") + (a.effect?.pseudoElement ?? "");
      return { name: String(name), where: String(where).slice(0, 60), duration: Number(t.duration) || 0, iterations: t.iterations };
    };
    const tick = () => {
      for (const a of document.getAnimations()) {
        if (a.playState !== "running") continue;
        const d = describe(a);
        if (d.duration > 1 || d.iterations === Infinity) seen.set(d.name + "@" + d.where, d);
      }
      window.__reducedRec.raf = requestAnimationFrame(tick);
    };
    window.__reducedRec = { seen, raf: requestAnimationFrame(tick) };
  });
}
const take = (page) => page.evaluate(() => { const list = [...window.__reducedRec.seen.values()]; window.__reducedRec.seen.clear(); return list; });
const store = appStore;

async function pass(mode) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: mode === "os" ? "reduce" : "no-preference" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const surfaces = {};
  // Between the halves of an open/close action and after an action: with
  // motion on, until the recorder has caught an animation (then until it has
  // finished, so the next surface starts clean); with reduced motion, a few
  // frames and a short DOM-quiet window, which is when an animation would
  // have started. Replaces the fixed 200-600 ms sleeps.
  const beat = async () => {
    if (mode === "motion") {
      await page
        .waitForFunction(() => window.__reducedRec.seen.size > 0, null, { timeout: 2000, polling: "raf" })
        .catch(() => {});
    } else {
      await frames(page, 3);
    }
  };
  const settle = async () => {
    await beat();
    if (mode === "motion") {
      await page.evaluate(() =>
        Promise.race([
          Promise.all(
            document
              .getAnimations()
              .filter((a) => Number.isFinite(a.effect?.getComputedTiming?.().endTime))
              .map((a) => a.finished.catch(() => {})),
          ),
          new Promise((done) => setTimeout(done, 1500)),
        ]),
      );
    }
    await quiet(page, { idleMs: 120, timeout: 2000 });
    await frames(page, 2);
  };
  const run = async (name, action) => {
    await take(page);
    try { await action(); } catch (error) { surfaces[name] = { error: String(error).split("\n")[0] }; return; }
    await settle();
    surfaces[name] = await take(page);
  };
  const boot = async (scene) => {
    await gotoApp(page, baseUrl + "/?scene=" + scene + "&lang=en");
    if (mode === "setting") await store(page, "s.updateSettings({ reduceMotion: true })");
    await quiet(page);
    await startRecorder(page);
  };

  await boot("welcome");
  await run("welcome entrance", async () => { await store(page, "s.setWelcomeOpen(false)"); await store(page, "s.setWelcomeOpen(true)"); });

  await boot("docs");
  await run("tree folder toggle", async () => {
    const folder = page.locator("[data-rel][aria-expanded]").first();
    await folder.click();
    await beat();
    await folder.click();
  });
  const rels = await page.evaluate(() => [...document.querySelectorAll("[data-rel]")].map((el) => el.getAttribute("data-rel")).filter((r) => /\.(md|ts|json|py|go)$/.test(r)).slice(0, 3));
  await run("tab open", async () => { for (const rel of rels) await store(page, "s.openFile(a, { preview: false })", ATLAS + "/" + rel); });
  await run("tab switch (view transition)", async () => { await page.locator('.tabbar__tab[aria-selected="false"]').first().click(); });
  await run("tab close", async () => { const tab = page.locator(".tabbar__tab").last(); await tab.hover(); await tab.locator(".tabbar__close").click(); });
  await run("tab menu", async () => { await page.locator(".tabbar__tab").first().click({ button: "right" }); await page.locator(".lm-menu").waitFor(); await beat(); await page.keyboard.press("Escape"); });
  await run("tooltip / button hover", async () => { await page.locator("[data-tip]").first().hover(); await beat(); await page.mouse.move(700, 450); });
  await run("sidebar view switch", async () => { await store(page, "s.setSidebarView('search')"); await beat(); await store(page, "s.setSidebarView('files')"); });
  await run("sidebar toggle", async () => { await store(page, "s.toggleSidebar()"); await beat(); await store(page, "s.toggleSidebar()"); });
  await run("command palette", async () => { await store(page, "s.setPaletteOpen(true)"); await beat(); await store(page, "s.setPaletteOpen(false)"); });
  await run("quick open", async () => { await store(page, "s.setQuickOpenOpen(true)"); await page.locator(".quickopen").waitFor(); await beat(); await store(page, "s.setQuickOpenOpen(false)"); });
  await run("settings modal", async () => { await store(page, "s.setSettingsOpen(true)"); await page.locator(".lm-modal").waitFor(); await beat(); await store(page, "s.setSettingsOpen(false)"); });
  await run("terminal drawer", async () => { await store(page, "s.setTerminalOpen(true)"); await beat(); await store(page, "s.setTerminalOpen(false)"); });
  await run("outline panel", async () => { await store(page, "s.setOutlineOpen(true)"); await beat(); await store(page, "s.setOutlineOpen(false)"); });
  await run("split view", async () => { await store(page, "s.openActiveInSplit()"); });

  await boot("audio");
  await run("audio record + arm", async () => {
    await page.locator(".media-audio__play").click();
    await beat();
    await page.locator(".media-audio__play").click();
  });

  if (shotsEnabled) await page.screenshot({ path: outDir + "/" + mode + ".png" });
  await context.close();
  return { surfaces, errors };
}

const modes = ["motion", "setting", "os"];
const passes = await Promise.all(modes.map((mode) => pass(mode)));
const report = Object.fromEntries(modes.map((mode, index) => [mode, passes[index]]));
if (shotsEnabled) fs.writeFileSync(outDir + "/report.json", JSON.stringify(report, null, 2));
await browser.close();

let failed = 0;
for (const [mode, { surfaces, errors }] of Object.entries(report)) {
  for (const [name, seen] of Object.entries(surfaces)) {
    const count = Array.isArray(seen) ? seen.length : -1;
    // Motion on: the surface must animate, or its reduced-motion checks are vacuous.
    const ok = mode === "motion" ? count > 0 : count === 0;
    if (!ok) failed += 1;
    const detail = Array.isArray(seen) ? seen.slice(0, 4).map((s) => s.name + "@" + s.where + " " + Math.round(s.duration) + "ms").join("; ") : seen.error;
    console.log((ok ? "PASS " : "FAIL ") + mode.padEnd(7) + " " + name.padEnd(30) + " animations=" + count + (detail ? "  " + detail : ""));
  }
  if (errors.length) { failed += 1; console.log("FAIL " + mode + " page errors: " + errors.join(" | ")); }
}
process.exit(failed ? 1 : 0);
