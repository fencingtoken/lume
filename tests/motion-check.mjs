import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";
import process from "node:process";

/**
 * Motion verification for Lume.
 *
 * Drives the real app on the shared Vite dev server and captures deterministic
 * frame sequences at ~0/60/120/200ms for every animated surface:
 *
 *  1. Playwright's clock is paused so delayed unmounts (collapse, tab close,
 *     drawer exit, modal exit) cannot race the captures.
 *  2. CSS animations/transitions on the surface are paused through the Web
 *     Animations API and seeked to the frame time, so screenshots show exactly
 *     the requested beat instead of being limited by screenshot latency.
 *  3. Probes read computed opacity/transform/height/width, transient classes
 *     and animation counts at each frame.
 *
 * Also verifies prefers-reduced-motion, the in-app reduceMotion setting,
 * enlarged UI metrics at 1440x900 / 980x620, absence of layout shift and
 * console errors.
 *
 * Usage: node scripts/motion-check.mjs
 * Env:   LUME_URL (default http://127.0.0.1:5183)
 *        LUME_MOTION_SHOTS (default .screenshots/motion)
 */

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const outDir = process.env.LUME_MOTION_SHOTS ?? ".screenshots/motion";
const scenePath = "/?scene=docs&theme=ink&lang=en";
const FRAME_TIMES = [0, 60, 120, 200];

await mkdir(outDir, { recursive: true });

const failures = [];
const checks = [];
const report = { frames: {}, checks: [], viewport: {} };

function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  if (!ok) failures.push(name + (detail ? " :: " + detail : ""));
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  [" + detail + "]" : ""));
}

function near(value, expected, tolerance = 1.5) {
  return Math.abs(value - expected) <= tolerance;
}

async function openPage(browser, viewport, contextOptions = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, ...contextOptions });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push("pageerror: " + String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text());
  });
  await page.goto(base + scenePath, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  return { context, page, errors };
}

async function setScopeTime(page, selectors, time, subtree) {
  return page.evaluate(
    ({ selectors, time, subtree }) => {
      const list = [];
      for (const selector of selectors) {
        for (const root of document.querySelectorAll(selector)) {
          if (subtree) list.push(...root.getAnimations({ subtree: true }));
          else list.push(...root.getAnimations());
        }
      }
      for (const animation of list) {
        try {
          animation.pause();
          animation.currentTime = time;
        } catch {
          // Infinite spinners and detached nodes cannot be seeked; ignore.
        }
      }
      return list.length;
    },
    { selectors, time, subtree },
  );
}

async function finishAnimations(page) {
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) {
      try {
        animation.finish();
      } catch {
        try {
          animation.play();
        } catch {
          // ignore
        }
      }
    }
  });
}

/**
 * Trigger an action with the clock paused, freeze the surface animations and
 * capture frames at FRAME_TIMES. advance maps a frame time to extra clock ms
 * to run before that frame (used to let exit timers unmount / commit).
 */
async function captureFrozen(page, name, options) {
  const { trigger, selectors, probe, runFor = 0, advance = {}, subtree = false } = options;
  await page.clock.pauseAt(new Date());
  await trigger();
  // React commits event handlers/effects on MessageChannel, not the faked clock.
  await page.waitForTimeout(30);
  if (runFor > 0) {
    await page.clock.runFor(runFor);
    await page.waitForTimeout(60);
  }
  const started = Date.now();
  const frames = [];
  for (const frame of FRAME_TIMES) {
    if (advance[frame]) {
      await page.clock.runFor(advance[frame]);
      await page.waitForTimeout(60);
    }
    const animations = await setScopeTime(page, selectors, frame, subtree);
    const data = probe ? await probe(page) : null;
    await page.screenshot({ path: outDir + "/" + name + "-" + String(frame).padStart(3, "0") + "ms.png" });
    frames.push({ frame, wallClock: Date.now() - started, animations, data });
  }
  await finishAnimations(page);
  await page.clock.resume();
  await page.waitForTimeout(480);
  report.frames[name] = frames;
  return frames;
}

async function boxOf(page, selector) {
  const box = await page.locator(selector).first().boundingBox();
  return box ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } : null;
}

const browser = await chromium.launch();

/* -------------------------------------------------------------------------
   1. Enlarged UI metrics + responsive layout (1440x900, 980x620)
   ------------------------------------------------------------------------- */
{
  for (const [name, width, height] of [["layout-1440x900", 1440, 900], ["layout-980x620", 980, 620]]) {
    const { context, page, errors } = await openPage(browser, { width, height });
    const metrics = await page.evaluate(() => {
      const treeRow = document.querySelector(".explorer-row");
      const treeIcon = document.querySelector(".explorer-ic svg");
      const header = document.querySelector(".explorer-label");
      const rail = document.querySelector(".activity-rail").getBoundingClientRect();
      const railGlyph = document.querySelector(".activity-rail .lm-icon-btn svg").getBoundingClientRect();
      const app = document.querySelector(".app");
      return {
        railWidth: Math.round(rail.width),
        rowHeight: Math.round(treeRow.getBoundingClientRect().height),
        rowFont: getComputedStyle(treeRow).fontSize,
        iconSize: Number(treeIcon.getAttribute("width")),
        iconComputed: getComputedStyle(treeIcon).width,
        headerFont: getComputedStyle(header).fontSize,
        railGlyph: Math.round(railGlyph.width),
        railButton: Math.round(document.querySelector(".activity-rail .lm-icon-btn").getBoundingClientRect().width),
        scrollLeft: app.scrollLeft,
        titlebarX: Math.round(document.querySelector(".titlebar").getBoundingClientRect().x),
      };
    });
    report.viewport[name] = metrics;
    await page.screenshot({ path: outDir + "/" + name + ".png" });
    check(
      name + ": tree rows 30px / 13.5px / 18px icons",
      metrics.rowHeight === 30 && metrics.rowFont === "13.5px" && metrics.iconSize === 18 && metrics.iconComputed === "18px",
      JSON.stringify(metrics),
    );
    check(
      name + ": rail 54px / 20px glyph / 32px hit / 11.5px header",
      metrics.railWidth === 54 && metrics.railGlyph === 20 && metrics.railButton === 32 && metrics.headerFont === "11.5px",
      "rail=" + metrics.railWidth,
    );
    check(name + ": shell does not scroll sideways", metrics.scrollLeft === 0 && metrics.titlebarX === 0, "scrollLeft=" + metrics.scrollLeft);
    check(name + ": no console errors", errors.length === 0, errors.slice(0, 4).join(" | "));
    await context.close();
  }
}

/* -------------------------------------------------------------------------
   2. Main motion pass at 1440x900
   ------------------------------------------------------------------------- */
{
  const { context, page, errors } = await openPage(browser, { width: 1440, height: 900 });
  await page.clock.install();

  // 2a. File tree - expand (examples starts collapsed).
  const assetsBefore = await boxOf(page, '.explorer-row:has-text("assets")');
  const expandFrames = await captureFrozen(page, "tree-expand", {
    trigger: () => page.locator(".explorer-row", { hasText: /^examples$/ }).first().click(),
    runFor: 60,
    selectors: [".explorer-row.is-revealing", ".explorer-skeleton-row.is-revealing"],
    probe: (target) =>
      target.evaluate(() => {
        const child = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "demo.ipynb");
        const revealing = Array.from(document.querySelectorAll(".explorer-row.is-revealing"));
        return {
          childFound: Boolean(child),
          childOpacity: child ? Number(getComputedStyle(child).opacity) : null,
          childTransform: child ? getComputedStyle(child).transform : null,
          revealing: revealing.length,
          animationDelays: revealing.slice(0, 5).map((row) => getComputedStyle(row).animationDelay),
        };
      }),
  });
  const expand0 = expandFrames.find((frame) => frame.frame === 0)?.data;
  const expand60 = expandFrames.find((frame) => frame.frame === 60)?.data;
  const expand200 = expandFrames.find((frame) => frame.frame === 200)?.data;
  check(
    "tree expand: frame 0 starts at opacity 0 / translateY(3px)",
    expand0.childFound && expand0.childOpacity === 0 && expand0.childTransform !== "none",
    JSON.stringify(expand0),
  );
  check(
    "tree expand: mid-frame is partially transparent (motion running)",
    expand60.childOpacity > 0 && expand60.childOpacity < 1,
    JSON.stringify({ opacity: expand60.childOpacity, transform: expand60.childTransform }),
  );
  check("tree expand: stagger delays are capped", Math.max(...expand0.animationDelays.map((value) => parseFloat(value))) <= 0.096, JSON.stringify(expand0.animationDelays));
  check(
    "tree expand: settles at opacity 1 by 200ms",
    expand200.childOpacity === 1 && (expand200.childTransform === "none" || expand200.childTransform === "matrix(1, 0, 0, 1, 0, 0)"),
    JSON.stringify(expand200),
  );
  await page.waitForTimeout(500);
  const assetsAfter = await boxOf(page, '.explorer-row:has-text("assets")');
  check("tree expand: rows above stay put", JSON.stringify(assetsBefore) === JSON.stringify(assetsAfter), JSON.stringify({ assetsBefore, assetsAfter }));

  // 2b. File tree - collapse (docs starts expanded).
  const tabbarBefore = await boxOf(page, ".tabbar");
  const collapseFrames = await captureFrozen(page, "tree-collapse", {
    trigger: () => page.locator(".explorer-row", { hasText: /^docs$/ }).first().click(),
    selectors: [".explorer-row.is-collapsing", ".explorer-skeleton-row.is-collapsing"],
    advance: { 200: 180 },
    probe: (target) =>
      target.evaluate(() => {
        const child = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent?.includes("architecture.md"));
        return {
          childFound: Boolean(child),
          childOpacity: child ? Number(getComputedStyle(child).opacity) : null,
          collapsing: document.querySelectorAll(".explorer-row.is-collapsing").length,
          rows: document.querySelectorAll(".explorer-row").length,
        };
      }),
  });
  const collapse0 = collapseFrames.find((frame) => frame.frame === 0)?.data;
  const collapse60 = collapseFrames.find((frame) => frame.frame === 60)?.data;
  const collapse200 = collapseFrames.find((frame) => frame.frame === 200)?.data;
  check("tree collapse: frame 0 children still mounted", collapse0.childFound && collapse0.collapsing > 0, JSON.stringify(collapse0));
  check(
    "tree collapse: children fade while still mounted",
    collapse60.childFound && collapse60.collapsing > 0 && collapse60.childOpacity < 1,
    JSON.stringify(collapse60),
  );
  check("tree collapse: unmounted after the exit beat", collapse200.childFound === false && collapse200.collapsing === 0, JSON.stringify(collapse200));
  check("tree collapse: tab bar does not jump", JSON.stringify(tabbarBefore) === JSON.stringify(await boxOf(page, ".tabbar")), "");

  // 2c. Keyboard navigation is immediate (motion never blocks focus).
  await page.locator(".explorer-row", { hasText: /^assets$/ }).first().click();
  await page.waitForTimeout(60);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(60);
  const keyboard = await page.evaluate(() => {
    const tree = document.querySelector(".explorer-tree");
    const activeId = tree?.getAttribute("aria-activedescendant");
    const active = activeId ? document.getElementById(activeId) : null;
    return {
      activeId,
      focusedText: active?.textContent ?? null,
      focusedRows: document.querySelectorAll(".explorer-row.is-focused").length,
      enterAnimations: document.querySelectorAll(".is-revealing").length,
    };
  });
  check("tree keyboard: arrows move focus without triggering reveals", Boolean(keyboard.activeId) && keyboard.focusedRows === 1 && keyboard.enterAnimations === 0, JSON.stringify(keyboard));

  // 2d. Tabs - mount scale/fade, then close width/opacity beat.
  const tabCountBefore = await page.locator(".tabbar__tab").count();
  const openTabFrames = await captureFrozen(page, "tab-open", {
    trigger: () => page.locator(".explorer-row", { hasText: "CHANGELOG" }).first().click(),
    selectors: [".tabbar__tab.is-active"],
    probe: (target) =>
      target.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll(".tabbar__tab"));
        const active = tabs.find((tab) => tab.classList.contains("is-active"));
        return {
          count: tabs.length,
          opacity: active ? Number(getComputedStyle(active).opacity) : null,
          transform: active ? getComputedStyle(active).transform : null,
          draggable: active ? active.getAttribute("draggable") : null,
        };
      }),
  });
  const openTab0 = openTabFrames.find((frame) => frame.frame === 0)?.data;
  const openTab60 = openTabFrames.find((frame) => frame.frame === 60)?.data;
  const openTab200 = openTabFrames.find((frame) => frame.frame === 200)?.data;
  check("tab open: starts scaled/faded", openTab0.count === tabCountBefore + 1 && openTab0.opacity < 1 && openTab0.transform !== "none", JSON.stringify(openTab0));
  check("tab open: mid-frame is still settling", openTab60.opacity > 0 && openTab60.opacity < 1, JSON.stringify(openTab60));
  check("tab open: settles visible, still draggable", openTab200.opacity === 1 && openTab200.draggable === "true", JSON.stringify(openTab200));

  const closingTab = page.locator(".tabbar__tab").last();
  await closingTab.hover();
  const closeTabFrames = await captureFrozen(page, "tab-close", {
    trigger: () => closingTab.locator(".tabbar__close").click(),
    selectors: [".tabbar__tab.is-closing"],
    advance: { 60: 40, 200: 180 },
    probe: (target) =>
      target.evaluate(() => {
        const tabs = Array.from(document.querySelectorAll(".tabbar__tab"));
        const closing = tabs.find((tab) => tab.classList.contains("is-closing"));
        return {
          count: tabs.length,
          closing: Boolean(closing),
          width: closing ? Math.round(closing.getBoundingClientRect().width) : null,
          opacity: closing ? Number(getComputedStyle(closing).opacity) : null,
        };
      }),
  });
  const closeTab0 = closeTabFrames.find((frame) => frame.frame === 0)?.data;
  const closeTab60 = closeTabFrames.find((frame) => frame.frame === 60)?.data;
  const closeTab200 = closeTabFrames.find((frame) => frame.frame === 200)?.data;
  check("tab close: starts at full width", closeTab0.closing && closeTab0.width >= 90, JSON.stringify(closeTab0));
  check("tab close: width shrinks and opacity fades", closeTab60.closing && closeTab60.width < closeTab0.width && closeTab60.opacity < 1, JSON.stringify(closeTab60));
  check("tab close: store removes the tab after the beat", closeTab200.closing === false && closeTab200.count === tabCountBefore, JSON.stringify(closeTab200));

  // 2e. Sidebar view switch - directional fade + 4px slide.
  const tabbarStable = await boxOf(page, ".tabbar");
  const railTop = page.locator(".activity-rail__group").first().locator(".lm-icon-btn");
  const gitFrames = await captureFrozen(page, "sidebar-git", {
    trigger: () => railTop.nth(1).click(),
    selectors: [".sidebar-pane.is-enter-forward"],
    probe: (target) =>
      target.evaluate(() => {
        const pane = document.querySelector(".sidebar-pane:not([hidden])");
        const style = pane ? getComputedStyle(pane) : null;
        return {
          className: pane ? pane.className : null,
          opacity: style ? Number(style.opacity) : null,
          transform: style ? style.transform : null,
        };
      }),
  });
  const git60 = gitFrames.find((frame) => frame.frame === 60)?.data;
  check(
    "sidebar forward: fades and slides up from +4px",
    git60.className.includes("is-enter-forward") && git60.opacity > 0 && git60.opacity < 1 && git60.transform !== "none",
    JSON.stringify(git60),
  );
  const searchFrames = await captureFrozen(page, "sidebar-search", {
    trigger: () => railTop.nth(2).click(),
    selectors: [".sidebar-pane.is-enter-forward"],
  });
  const search60 = searchFrames.find((frame) => frame.frame === 60);
  check("sidebar switch: search pane animates", search60.animations > 0 && search60.wallClock >= 60, JSON.stringify({ animations: search60.animations, wallClock: search60.wallClock }));
  const filesFrames = await captureFrozen(page, "sidebar-files", {
    trigger: () => railTop.nth(0).click(),
    selectors: [".sidebar-pane.is-enter-back"],
    probe: (target) =>
      target.evaluate(() => {
        const pane = document.querySelector(".sidebar-pane:not([hidden])");
        const style = pane ? getComputedStyle(pane) : null;
        return { className: pane ? pane.className : null, opacity: style ? Number(style.opacity) : null, transform: style ? style.transform : null };
      }),
  });
  const files60 = filesFrames.find((frame) => frame.frame === 60)?.data;
  check("sidebar back: reverse direction from -4px", files60.className.includes("is-enter-back") && files60.transform !== "none", JSON.stringify(files60));
  await page.waitForTimeout(300);
  check("sidebar switch: tab bar geometry stable", JSON.stringify(tabbarStable) === JSON.stringify(await boxOf(page, ".tabbar")), "");

  // 2f. Terminal drawer - height eases in/out; unmount after exit.
  const statusbarBefore = await boxOf(page, ".statusbar");
  const terminalButton = page.locator(".activity-rail__group--bottom .lm-icon-btn").first();
  const terminalOpenFrames = await captureFrozen(page, "terminal-open", {
    trigger: () => terminalButton.click(),
    selectors: [".app-terminal"],
    probe: (target) =>
      target.evaluate(() => {
        const terminal = document.querySelector(".app-terminal");
        return {
          exists: Boolean(terminal),
          height: terminal ? Math.round(terminal.getBoundingClientRect().height) : 0,
          opacity: terminal ? Number(getComputedStyle(terminal).opacity) : null,
        };
      }),
  });
  const terminalHeights = terminalOpenFrames.map((frame) => frame.data?.height ?? 0);
  const terminalOpacities = terminalOpenFrames.map((frame) => frame.data?.opacity ?? null);
  check(
    "terminal open: height eases from ~0 and opacity ramps",
    terminalHeights[0] < 20 && terminalHeights[1] > terminalHeights[0] && terminalHeights[3] > 180 && terminalOpacities[1] < 1,
    JSON.stringify({ terminalHeights, terminalOpacities }),
  );
  await page.waitForTimeout(450);
  const terminalSettled = await boxOf(page, ".app-terminal");
  check("terminal open: settles at 260px", near(terminalSettled.h, 260, 2), JSON.stringify(terminalSettled));

  const terminalCloseFrames = await captureFrozen(page, "terminal-close", {
    trigger: () => terminalButton.click(),
    selectors: [".app-terminal"],
    advance: { 200: 220 },
    probe: (target) =>
      target.evaluate(() => {
        const terminal = document.querySelector(".app-terminal");
        return {
          exists: Boolean(terminal),
          closing: terminal ? terminal.classList.contains("is-closing") : false,
          height: terminal ? Math.round(terminal.getBoundingClientRect().height) : 0,
        };
      }),
  });
  const terminalCloseHeights = terminalCloseFrames.map((frame) => frame.data?.height ?? 0);
  check(
    "terminal close: height shrinks to 0 and the mounted panel is hidden, not destroyed",
    terminalCloseHeights[0] > 200 && terminalCloseHeights[1] < terminalCloseHeights[0] && terminalCloseHeights[3] === 0 && terminalCloseFrames[3].data.exists === true,
    JSON.stringify(terminalCloseHeights),
  );
  check("terminal drawer: status bar stays pinned", JSON.stringify(statusbarBefore) === JSON.stringify(await boxOf(page, ".statusbar")), "");

  // 2g. Command palette - capped stagger on open, fade-out on close.
  const paletteFrames = await captureFrozen(page, "palette-open", {
    trigger: () => page.keyboard.press("Meta+k"),
    selectors: [".palette-layer"],
    subtree: true,
    probe: (target) =>
      target.evaluate(() => {
        const palette = document.querySelector(".palette");
        const items = Array.from(document.querySelectorAll(".palette__item")).slice(0, 16);
        return {
          exists: Boolean(palette),
          entering: palette ? palette.classList.contains("is-entering") : false,
          opacity: palette ? Number(getComputedStyle(palette).opacity) : null,
          itemOpacities: items.slice(0, 5).map((item) => Number(getComputedStyle(item).opacity)),
          delays: items.map((item) => getComputedStyle(item).animationDelay),
        };
      }),
  });
  const palette0 = paletteFrames.find((frame) => frame.frame === 0)?.data;
  const palette60 = paletteFrames.find((frame) => frame.frame === 60)?.data;
  const paletteMaxDelay = Math.max(...palette0.delays.map((value) => parseFloat(value)));
  check("palette open: layer fades in", palette0.exists && palette0.opacity < 0.4, JSON.stringify({ opacity: palette0.opacity }));
  check(
    "palette open: item stagger is capped (<=108ms) and visible mid-flight",
    palette0.entering && paletteMaxDelay > 0 && paletteMaxDelay <= 0.108 && palette60.itemOpacities.some((value) => value > 0 && value < 1),
    JSON.stringify({ delays: paletteMaxDelay, items: palette60.itemOpacities }),
  );
  await page.waitForTimeout(400);
  const paletteCloseFrames = await captureFrozen(page, "palette-close", {
    trigger: () => page.keyboard.press("Escape"),
    selectors: [".palette-layer"],
    subtree: true,
    advance: { 200: 180 },
    probe: (target) =>
      target.evaluate(() => {
        const layer = document.querySelector(".palette-layer");
        return {
          exists: Boolean(layer),
          closing: layer ? layer.classList.contains("is-closing") : false,
          opacity: layer ? Number(getComputedStyle(layer).opacity) : null,
        };
      }),
  });
  check("palette close: fades before unmount", paletteCloseFrames[0].data.closing && paletteCloseFrames[1].data.opacity < 1, JSON.stringify(paletteCloseFrames.map((frame) => frame.data)));
  check("palette close: unmounted after the exit beat", paletteCloseFrames[3].data.exists === false, "");

  // 2h. Settings modal - modal + section reveals, exit before unmount.
  const settingsFrames = await captureFrozen(page, "settings-open", {
    trigger: () => page.keyboard.press("Meta+,"),
    selectors: [".lm-modal-layer"],
    subtree: true,
    probe: (target) =>
      target.evaluate(() => {
        const layer = document.querySelector(".lm-modal-layer");
        const modal = document.querySelector(".lm-modal");
        return {
          exists: Boolean(layer),
          opacity: layer ? Number(getComputedStyle(layer).opacity) : null,
          modalOpacity: modal ? Number(getComputedStyle(modal).opacity) : null,
          sectionDelays: Array.from(document.querySelectorAll(".settings > .settings-section")).slice(0, 4).map((section) => getComputedStyle(section).animationDelay),
        };
      }),
  });
  const settings0 = settingsFrames.find((frame) => frame.frame === 0)?.data;
  const settings60 = settingsFrames.find((frame) => frame.frame === 60)?.data;
  check("settings open: modal starts transparent", settings0.exists && settings0.modalOpacity < 0.3, JSON.stringify(settings0));
  check("settings open: sections stagger in order", settings60.sectionDelays.join(",") === "0s,0.014s,0.028s,0.042s", JSON.stringify(settings60.sectionDelays));
  await page.waitForTimeout(450);
  const settingsCloseFrames = await captureFrozen(page, "settings-close", {
    trigger: () => page.keyboard.press("Escape"),
    selectors: [".lm-modal-layer"],
    subtree: true,
    advance: { 200: 180 },
    probe: (target) =>
      target.evaluate(() => {
        const layer = document.querySelector(".lm-modal-layer");
        return { exists: Boolean(layer), closing: layer ? layer.classList.contains("is-closing") : false, opacity: layer ? Number(getComputedStyle(layer).opacity) : null };
      }),
  });
  check("settings close: fade-out before unmount", settingsCloseFrames[0].data.closing && settingsCloseFrames[1].data.opacity < 1, JSON.stringify(settingsCloseFrames.map((frame) => frame.data)));
  check("settings close: unmounted after exit", settingsCloseFrames[3].data.exists === false, "");

  // 2i. Outline panel - width + fade enter/exit.
  const outlineButton = page.locator(".activity-rail__group--bottom .lm-icon-btn").nth(1);
  const outlineCloseFrames = await captureFrozen(page, "outline-close", {
    trigger: () => outlineButton.click(),
    selectors: [".app-outline"],
    advance: { 200: 220 },
    probe: (target) =>
      target.evaluate(() => {
        const outline = document.querySelector(".app-outline");
        return {
          exists: Boolean(outline),
          closing: outline ? outline.classList.contains("is-closing") : false,
          width: outline ? Math.round(outline.getBoundingClientRect().width) : 0,
          opacity: outline ? Number(getComputedStyle(outline).opacity) : null,
        };
      }),
  });
  check("outline close: width + opacity shrink before unmount", outlineCloseFrames[0].data.width > 100 && outlineCloseFrames[1].data.width < outlineCloseFrames[0].data.width && outlineCloseFrames[3].data.exists === false, JSON.stringify(outlineCloseFrames.map((frame) => frame.data)));
  const outlineOpenFrames = await captureFrozen(page, "outline-open", {
    trigger: () => outlineButton.click(),
    selectors: [".app-outline"],
    probe: (target) =>
      target.evaluate(() => {
        const outline = document.querySelector(".app-outline");
        return {
          exists: Boolean(outline),
          width: outline ? Math.round(outline.getBoundingClientRect().width) : 0,
          opacity: outline ? Number(getComputedStyle(outline).opacity) : null,
        };
      }),
  });
  check("outline open: width grows from 0 with fade", outlineOpenFrames[0].data.width < 120 && outlineOpenFrames[2].data.width > outlineOpenFrames[0].data.width && outlineOpenFrames[2].data.opacity > 0.5, JSON.stringify(outlineOpenFrames.map((frame) => frame.data)));

  // 2j. Theme crossfade class is applied to chrome, then removed.
  const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.locator(".activity-rail__group--bottom .lm-icon-btn").nth(2).click();
  await page.waitForTimeout(120);
  const crossfadeActive = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    crossfade: document.documentElement.classList.contains("lm-theme-transition"),
    rowTransition: getComputedStyle(document.querySelector(".explorer-row")).transitionDuration,
  }));
  await page.waitForTimeout(420);
  const crossfadeDone = await page.evaluate(() => document.documentElement.classList.contains("lm-theme-transition"));
  check("theme switch: short crossfade class on chrome, then cleared", crossfadeActive.crossfade && crossfadeActive.theme !== themeBefore && !crossfadeDone, JSON.stringify({ themeBefore, crossfadeActive, crossfadeDone }));

  // 2k. Resize drags never animate the sidebar/tree.
  const resizeGuard = await page.evaluate(() => {
    const app = document.querySelector(".app");
    app.dataset.resizing = "true";
    const row = document.querySelector(".explorer-row");
    const pane = document.querySelector(".sidebar-pane");
    const rowStyle = getComputedStyle(row);
    const paneStyle = getComputedStyle(pane);
    const result = {
      rowTransition: rowStyle.transitionDuration,
      rowAnimation: rowStyle.animationName,
      paneAnimation: paneStyle.animationName,
    };
    app.dataset.resizing = "false";
    app.dataset.resizingTerminal = "true";
    const terminal = document.querySelector(".app-terminal");
    result.terminalAnimation = terminal ? getComputedStyle(terminal).animationName : "none";
    app.dataset.resizingTerminal = "false";
    return result;
  });
  check(
    "resize drags disable row/pane motion",
    resizeGuard.rowTransition === "0s" && resizeGuard.paneAnimation === "none",
    JSON.stringify(resizeGuard),
  );

  check("main pass: no console errors", errors.length === 0, errors.slice(0, 6).join(" | "));
  await context.close();
}

/* -------------------------------------------------------------------------
   3. Welcome content stagger
   ------------------------------------------------------------------------- */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto(base + "/?scene=welcome&theme=paper&lang=en", { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  const welcome = await page.evaluate(() => {
    const style = (selector) => {
      const element = document.querySelector(selector);
      return element ? { delay: getComputedStyle(element).animationDelay, name: getComputedStyle(element).animationName } : null;
    };
    return {
      title: style(".welcome-title"),
      sub: style(".welcome-sub"),
      recent: style(".welcome-recent-item"),
      eyebrow: style(".welcome-eyebrow"),
    };
  });
  await page.screenshot({ path: outDir + "/welcome-stagger.png" });
  check(
    "welcome: content reveals in a top-down stagger",
    welcome.eyebrow.name === "lm-reveal" && welcome.title.delay === "0.04s" && welcome.sub.delay === "0.08s" && welcome.recent.delay === "0.18s",
    JSON.stringify(welcome),
  );
  check("welcome: no console errors", errors.length === 0, errors.slice(0, 4).join(" | "));
  await context.close();
}

/* -------------------------------------------------------------------------
   4. Reduced motion - OS preference makes every beat instant
   ------------------------------------------------------------------------- */
{
  const { context, page, errors } = await openPage(browser, { width: 1440, height: 900 }, { reducedMotion: "reduce" });
  const media = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  check("reduced motion: media query active", media, "");

  const reduced = await page.evaluate(async () => {
    const out = {};
    out.rowTransition = parseFloat(getComputedStyle(document.querySelector(".explorer-row")).transitionDuration);
    const docs = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "docs");
    docs.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    out.collapse = {
      collapsing: document.querySelectorAll(".is-collapsing").length,
      hasArchitecture: Array.from(document.querySelectorAll(".explorer-row")).some((row) => row.textContent === "architecture.mdM"),
    };
    const examples = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "examples");
    examples.click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const demo = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "demo.ipynb");
    out.expand = {
      found: Boolean(demo),
      opacity: demo ? getComputedStyle(demo).opacity : null,
      revealing: document.querySelectorAll(".is-revealing").length,
    };
    const tab = document.querySelector(".tabbar__tab");
    const id = tab.dataset.tabId;
    tab.querySelector(".tabbar__close").click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    out.tab = {
      exists: Array.from(document.querySelectorAll(".tabbar__tab")).some((item) => item.dataset.tabId === id),
      closing: document.querySelectorAll(".tabbar__tab.is-closing").length,
    };
    return out;
  });

  check("reduced motion: transitions collapse to ~0s", reduced.rowTransition <= 0.001, String(reduced.rowTransition));
  check("reduced motion: tree collapse is instant", reduced.collapse.collapsing === 0 && reduced.collapse.hasArchitecture === false, JSON.stringify(reduced.collapse));
  check("reduced motion: expanded children appear at opacity 1", reduced.expand.found === true && reduced.expand.opacity === "1" && reduced.expand.revealing === 0, JSON.stringify(reduced.expand));
  check("reduced motion: tab closes instantly (no closing class)", reduced.tab.exists === false && reduced.tab.closing === 0, JSON.stringify(reduced.tab));

  await page.keyboard.press("Meta+k");
  await page.waitForTimeout(140);
  const paletteReduced = await page.evaluate(() => {
    const layer = document.querySelector(".palette-layer");
    const item = document.querySelector(".palette__item");
    return {
      exists: Boolean(layer),
      opacity: layer ? getComputedStyle(layer).opacity : null,
      itemDuration: item ? getComputedStyle(item).animationDuration : null,
      itemOpacity: item ? getComputedStyle(item).opacity : null,
    };
  });
  check(
    "reduced motion: palette fully visible, no stagger",
    paletteReduced.exists === true &&
      paletteReduced.opacity === "1" &&
      parseFloat(paletteReduced.itemDuration) <= 0.001 &&
      paletteReduced.itemOpacity === "1",
    JSON.stringify(paletteReduced),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(120);
  const paletteGone = await page.locator(".palette-layer").count();
  check("reduced motion: palette closes without an exit beat", paletteGone === 0, "still present: " + paletteGone);
  check("reduced motion: no console errors", errors.length === 0, errors.slice(0, 4).join(" | "));
  await context.close();
}

/* -------------------------------------------------------------------------
   5. In-app Reduce motion setting (persisted setting path)
   ------------------------------------------------------------------------- */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(base + scenePath, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  await page.keyboard.press("Meta+,");
  await page.locator(".lm-switch").first().waitFor();
  await page.locator('.lm-switch[aria-label*="otion"]').first().click();
  await page.waitForTimeout(150);
  const reduceFlag = await page.evaluate(() => document.documentElement.dataset.reduceMotion);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(350);
  const instant = await page.evaluate(async () => {
    const docs = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "docs");
    docs.click();
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { collapsing: document.querySelectorAll(".is-collapsing").length, rows: document.querySelectorAll(".explorer-row").length };
  });
  check("in-app reduce motion sets data-reduce-motion", reduceFlag === "true", String(reduceFlag));
  check("in-app reduce motion makes tree collapse instant", instant.collapsing === 0, JSON.stringify(instant));
  await context.close();
}

await browser.close();

report.checks = checks;
report.failures = failures;
await writeFile(outDir + "/report.json", JSON.stringify({ generatedAt: new Date().toISOString(), checks, frames: report.frames, viewport: report.viewport }, null, 2));

console.log("");
console.log("checks: " + (checks.length - failures.length) + "/" + checks.length + " passed");
console.log("frames + screenshots: " + outDir + "/ (report.json included)");
if (failures.length) {
  console.log("");
  console.log("FAILURES:");
  for (const failure of failures) console.log("  - " + failure);
  process.exitCode = 1;
}
