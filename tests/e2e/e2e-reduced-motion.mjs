// Reduced-motion coverage (docs/MOTION.md, "Reduced motion").
//
// Drives every animated surface three times: motion on (control: the recorder
// must see animations), the in-app reduceMotion setting, and the OS
// prefers-reduced-motion query. A per-frame recorder collects every animation
// in document.getAnimations() (CSS, transitions, WAAPI, view transitions) whose
// duration is over 1ms or that loops. With reduced motion that set must be empty.
//
// Run: LUME_URL=http://127.0.0.1:5183 node tests/e2e/e2e-reduced-motion.mjs
import fs from "node:fs";
import { appStore, baseUrl, getBrowser, quiet } from "./harness.mjs";

const outDir = process.env.LUME_REDUCED_OUT ?? ".screenshots/reduced-motion";
fs.mkdirSync(outDir, { recursive: true });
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
const settle = (page, ms = 450) => page.waitForTimeout(ms);

async function pass(mode) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: mode === "os" ? "reduce" : "no-preference" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const surfaces = {};
  const run = async (name, action) => {
    await take(page);
    try { await action(); } catch (error) { surfaces[name] = { error: String(error).split("\n")[0] }; return; }
    await settle(page);
    surfaces[name] = await take(page);
  };
  const boot = async (scene) => {
    await page.goto(baseUrl + "/?scene=" + scene + "&lang=en", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".app", { timeout: 30000 });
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
    await settle(page, 250);
    await folder.click();
  });
  const rels = await page.evaluate(() => [...document.querySelectorAll("[data-rel]")].map((el) => el.getAttribute("data-rel")).filter((r) => /\.(md|ts|json|py|go)$/.test(r)).slice(0, 3));
  await run("tab open", async () => { for (const rel of rels) await store(page, "s.openFile(a, { preview: false })", ATLAS + "/" + rel); });
  await run("tab switch (view transition)", async () => { await page.locator('.tabbar__tab[aria-selected="false"]').first().click(); });
  await run("tab close", async () => { const tab = page.locator(".tabbar__tab").last(); await tab.hover(); await tab.locator(".tabbar__close").click(); });
  await run("tab menu", async () => { await page.locator(".tabbar__tab").first().click({ button: "right" }); await settle(page, 200); await page.keyboard.press("Escape"); });
  await run("tooltip / button hover", async () => { await page.locator("[data-tip]").first().hover(); await settle(page, 500); await page.mouse.move(700, 450); });
  await run("sidebar view switch", async () => { await store(page, "s.setSidebarView('search')"); await settle(page, 200); await store(page, "s.setSidebarView('files')"); });
  await run("sidebar toggle", async () => { await store(page, "s.toggleSidebar()"); await settle(page, 350); await store(page, "s.toggleSidebar()"); });
  await run("command palette", async () => { await store(page, "s.setPaletteOpen(true)"); await settle(page, 250); await store(page, "s.setPaletteOpen(false)"); });
  await run("quick open", async () => { await store(page, "s.setQuickOpenOpen(true)"); await settle(page, 250); await store(page, "s.setQuickOpenOpen(false)"); });
  await run("settings modal", async () => { await store(page, "s.setSettingsOpen(true)"); await settle(page, 300); await store(page, "s.setSettingsOpen(false)"); });
  await run("terminal drawer", async () => { await store(page, "s.setTerminalOpen(true)"); await settle(page, 350); await store(page, "s.setTerminalOpen(false)"); });
  await run("outline panel", async () => { await store(page, "s.setOutlineOpen(true)"); await settle(page, 350); await store(page, "s.setOutlineOpen(false)"); });
  await run("split view", async () => { await store(page, "s.openActiveInSplit()"); });

  await boot("audio");
  await run("audio record + arm", async () => { await page.locator(".media-audio__play").click(); await settle(page, 600); await page.locator(".media-audio__play").click(); });

  await page.screenshot({ path: outDir + "/" + mode + ".png" });
  await context.close();
  return { surfaces, errors };
}

const report = {};
for (const mode of ["motion", "setting", "os"]) report[mode] = await pass(mode);
fs.writeFileSync(outDir + "/report.json", JSON.stringify(report, null, 2));
await browser.close();

let failed = 0;
for (const [mode, { surfaces, errors }] of Object.entries(report)) {
  for (const [name, seen] of Object.entries(surfaces)) {
    const count = Array.isArray(seen) ? seen.length : -1;
    const ok = mode === "motion" ? true : count === 0;
    if (!ok) failed += 1;
    const detail = Array.isArray(seen) ? seen.slice(0, 4).map((s) => s.name + "@" + s.where + " " + Math.round(s.duration) + "ms").join("; ") : seen.error;
    console.log((ok ? "PASS " : "FAIL ") + mode.padEnd(7) + " " + name.padEnd(30) + " animations=" + count + (detail ? "  " + detail : ""));
  }
  if (errors.length) { failed += 1; console.log("FAIL " + mode + " page errors: " + errors.join(" | ")); }
}
const controlSeen = Object.values(report.motion.surfaces).filter((s) => Array.isArray(s) && s.length > 0).length;
console.log("control: " + controlSeen + " surfaces animated with motion on");
if (controlSeen < 5) failed += 1;
process.exit(failed ? 1 : 0);
