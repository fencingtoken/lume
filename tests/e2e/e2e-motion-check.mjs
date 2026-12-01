import { baseUrl, getBrowser, shotsEnabled } from "./harness.mjs";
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
 * Usage: node tests/e2e/e2e-motion-check.mjs (also part of run-all.mjs)
 * Env:   LUME_URL (default http://127.0.0.1:5183), LUME_E2E_BROWSER
 *        LUME_MOTION_SHOTS (default .screenshots/motion); frame screenshots
 *        and report.json are review artefacts, skipped with LUME_E2E_SHOTS=0
 */

const base = baseUrl;
const outDir = process.env.LUME_MOTION_SHOTS ?? ".screenshots/motion";
const scenePath = "/?scene=docs&theme=ink&lang=en";
const FRAME_TIMES = [0, 60, 120, 200];

if (shotsEnabled) await mkdir(outDir, { recursive: true });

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

async function openPage(browser, viewport, contextOptions = {}, { fakeClock = false } = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, ...contextOptions });
  const page = await context.newPage();
  // Installing after load restarts performance.now() at 0 under the running
  // app (Playwright's fake clock counts from install), so install first.
  if (fakeClock) await page.clock.install();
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

// Holds every animation that starts on the captured surface (CSS animations,
// transitions, element.animate) at its first frame until setScopeTime seeks
// it. Without the hold a loaded machine can let a 180-260 ms animation run to
// completion on the real timeline (and be dropped) before the first seek, and
// the frozen frames then read the finished state.
async function holdScope(page, selectors, subtree) {
  await page.evaluate(
    ({ selectors, subtree }) => {
      const inScope = (node) =>
        node instanceof Element && selectors.some((selector) => (subtree ? node.closest(selector) : node.matches(selector)));
      const pause = (animation) => {
        if (animation.playState !== "running" || !inScope(animation.effect?.target)) return;
        try {
          animation.pause();
        } catch {
          // Infinite or detached animations cannot be paused; ignore.
        }
      };
      const onEvent = () => document.getAnimations().forEach(pause);
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const animation = animate.apply(this, args);
        pause(animation);
        return animation;
      };
      const types = ["transitionrun", "transitionstart", "animationstart"];
      for (const type of types) document.addEventListener(type, onEvent, true);
      window.__motionRelease = () => {
        Element.prototype.animate = animate;
        for (const type of types) document.removeEventListener(type, onEvent, true);
        delete window.__motionRelease;
      };
    },
    { selectors, subtree },
  );
}

async function releaseScope(page) {
  await page.evaluate(() => window.__motionRelease?.());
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
  // Pause at the page's own now: the fake clock lags Node's Date after earlier
  // pauses (pauseAt would fast-forward through pending timers) and can lead it
  // by a millisecond ("Cannot fast-forward to the past").
  // A small lead covers the round trip between reading the page clock and
  // pausing it, when the clock can move past the value read; grow it if not.
  for (const lead of [2, 20, 200]) {
    try {
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + lead);
      break;
    } catch (error) {
      if (lead === 200 || !String(error).includes("fast-forward to the past")) throw error;
    }
  }
  await holdScope(page, selectors, subtree);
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
    if (shotsEnabled) await page.screenshot({ path: outDir + "/" + name + "-" + String(frame).padStart(3, "0") + "ms.png" });
    frames.push({ frame, wallClock: Date.now() - started, animations, data });
  }
  await releaseScope(page);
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

const browser = await getBrowser();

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
    if (shotsEnabled) await page.screenshot({ path: outDir + "/" + name + ".png" });
    // Type scale and shell metrics from tokens.css: --tree-row-h 30px, --fs-13
    // row labels, --fs-11 header, --rail-w 44px with 32px buttons.
    check(
      name + ": tree rows 30px / 13px / 18px icons",
      metrics.rowHeight === 30 && metrics.rowFont === "13px" && metrics.iconSize === 18 && metrics.iconComputed === "18px",
      JSON.stringify(metrics),
    );
    check(
      name + ": rail 44px / 20px glyph / 32px hit / 11px header",
      metrics.railWidth === 44 && metrics.railGlyph === 20 && metrics.railButton === 32 && metrics.headerFont === "11px",
      "rail=" + metrics.railWidth + " button=" + metrics.railButton + " header=" + metrics.headerFont,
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
  const { context, page, errors } = await openPage(browser, { width: 1440, height: 900 }, {}, { fakeClock: true });

  // 2a. File tree - expand (examples starts collapsed). The tree is
  // virtualized: rows are absolutely positioned, the new children play a WAAPI
  // presence entrance (id explorer-row-presence, top-down stagger) and the rows
  // below slide down with a WAAPI translate (id explorer-row-slide).
  const treeProbe = (target, childText) =>
    target.evaluate((text) => {
      const rows = Array.from(document.querySelectorAll(".explorer-tree .explorer-row"));
      const child = rows.find((row) => row.textContent === text);
      const below = rows.find((row) => row.textContent === "media");
      const timed = (id) =>
        rows
          .flatMap((row) => row.getAnimations().filter((a) => a.id === id).map((a) => ({ y: Number(row.dataset.y), delay: a.effect.getTiming().delay })))
          .sort((a, b) => a.y - b.y);
      return {
        childFound: Boolean(child),
        childPosition: child ? getComputedStyle(child).position : null,
        childOpacity: child ? Number(getComputedStyle(child).opacity) : null,
        childTransform: child ? getComputedStyle(child).transform : null,
        belowTranslate: below ? getComputedStyle(below).translate : null,
        delays: timed("explorer-row-presence").map((item) => item.delay),
        slides: timed("explorer-row-slide").length,
      };
    }, childText);
  const assetsBefore = await boxOf(page, '.explorer-row:has-text("assets")');
  const expandFrames = await captureFrozen(page, "tree-expand", {
    trigger: () => page.locator(".explorer-row", { hasText: /^examples$/ }).first().click(),
    // The mock listing for examples resolves on the (paused) clock.
    runFor: 60,
    selectors: [".explorer-tree"],
    subtree: true,
    probe: (target) => treeProbe(target, "demo.ipynb"),
  });
  const expand0 = expandFrames.find((frame) => frame.frame === 0)?.data;
  const expand60 = expandFrames.find((frame) => frame.frame === 60)?.data;
  const expand200 = expandFrames.find((frame) => frame.frame === 200)?.data;
  check(
    "tree expand: frame 0 child is an absolute row at opacity 0 / translateY(5px) scale(0.997)",
    expand0.childFound && expand0.childPosition === "absolute" && expand0.childOpacity === 0 && expand0.childTransform !== "none",
    JSON.stringify(expand0),
  );
  check(
    "tree expand: mid-frame is partially transparent (motion running)",
    expand60.childOpacity > 0 && expand60.childOpacity < 1,
    JSON.stringify({ opacity: expand60.childOpacity, transform: expand60.childTransform }),
  );
  const expandDelays = expand0.delays;
  check(
    "tree expand: entrance stagger runs top-down, capped at 8 x 6ms",
    expandDelays.length > 1 && expandDelays.every((delay, i) => i === 0 || delay >= expandDelays[i - 1]) && expandDelays.at(-1) > 0 && Math.max(...expandDelays) <= 48,
    JSON.stringify(expandDelays),
  );
  check(
    "tree expand: rows below slide down (WAAPI translate), done by 200ms",
    expand0.slides > 0 && expand0.belowTranslate !== "none" && expand200.belowTranslate === "none",
    JSON.stringify({ slides: expand0.slides, from: expand0.belowTranslate, at200: expand200.belowTranslate }),
  );
  check(
    "tree expand: settles at opacity 1 by 200ms",
    expand200.childOpacity === 1 && (expand200.childTransform === "none" || expand200.childTransform === "matrix(1, 0, 0, 1, 0, 0)"),
    JSON.stringify(expand200),
  );
  await page.waitForTimeout(500);
  const assetsAfter = await boxOf(page, '.explorer-row:has-text("assets")');
  check("tree expand: rows above stay put", JSON.stringify(assetsBefore) === JSON.stringify(assetsAfter), JSON.stringify({ assetsBefore, assetsAfter }));

  // 2b. File tree - collapse (docs starts expanded). The store drops the
  // children at once; on-screen ones stay as inert .is-leaving rows at their
  // old y and fade bottom-up, then one commit drops them after the exit.
  const tabbarBefore = await boxOf(page, ".tabbar");
  const collapseProbe = (target) =>
    target.evaluate(() => {
      const rows = Array.from(document.querySelectorAll(".explorer-tree .explorer-row"));
      const child = rows.find((row) => row.textContent?.includes("architecture.md"));
      const leaving = rows.filter((row) => row.classList.contains("is-leaving"));
      const docs = rows.find((row) => row.textContent === "docs");
      return {
        docsExpanded: docs ? docs.getAttribute("aria-expanded") : null,
        childFound: Boolean(child),
        childLeaving: child ? child.classList.contains("is-leaving") : null,
        childInert: child ? !child.hasAttribute("data-rel") && child.getAttribute("role") === null && child.getAttribute("aria-hidden") === "true" : null,
        childOpacity: child ? Number(getComputedStyle(child).opacity) : null,
        leaving: leaving.length,
        leavingOpacities: leaving.map((row) => Number(getComputedStyle(row).opacity)),
        delays: leaving
          .map((row) => ({ y: Number(row.dataset.y), delay: row.getAnimations().find((a) => a.id === "explorer-row-presence")?.effect.getTiming().delay ?? null }))
          .sort((a, b) => a.y - b.y)
          .map((item) => item.delay),
      };
    });
  const collapseFrames = await captureFrozen(page, "tree-collapse", {
    trigger: () => page.locator(".explorer-row", { hasText: /^docs$/ }).first().click(),
    selectors: [".explorer-tree"],
    subtree: true,
    probe: collapseProbe,
  });
  const collapse0 = collapseFrames.find((frame) => frame.frame === 0)?.data;
  const collapse60 = collapseFrames.find((frame) => frame.frame === 60)?.data;
  const collapse200 = collapseFrames.find((frame) => frame.frame === 200)?.data;
  check(
    "tree collapse: one store change, children stay as inert leaving rows",
    collapse0.docsExpanded === "false" && collapse0.childFound && collapse0.childLeaving && collapse0.childInert && collapse0.childOpacity === 1,
    JSON.stringify(collapse0),
  );
  const collapseDelays = collapse0.delays;
  check(
    "tree collapse: exit stagger runs bottom-up, capped at 8 x 8ms",
    collapseDelays.length > 1 && collapseDelays.every((delay, i) => i === 0 || delay <= collapseDelays[i - 1]) && collapseDelays[0] > 0 && Math.max(...collapseDelays) <= 64,
    JSON.stringify(collapseDelays),
  );
  check("tree collapse: children fade while still mounted", collapse60.childFound && collapse60.childLeaving && collapse60.childOpacity < 1, JSON.stringify(collapse60));
  check("tree collapse: every leaving row has faded out by 200ms", collapse200.leaving > 0 && collapse200.leavingOpacities.every((value) => value === 0), JSON.stringify(collapse200));
  const collapseAfter = await collapseProbe(page);
  check("tree collapse: leaving rows dropped after the exit finishes", collapseAfter.leaving === 0 && collapseAfter.childFound === false, JSON.stringify(collapseAfter));
  check("tree collapse: tab bar does not jump", JSON.stringify(tabbarBefore) === JSON.stringify(await boxOf(page, ".tabbar")), "");

  // 2c. Keyboard navigation is immediate (motion never blocks focus). Roving
  // tabindex: the focused row holds DOM focus and the only tabindex=0.
  await page.locator(".explorer-row", { hasText: /^assets$/ }).first().click();
  await finishAnimations(page);
  await page.waitForTimeout(60);
  const keyboardStart = await page.evaluate(() => Number(document.activeElement?.dataset?.index));
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(60);
  const keyboard = await page.evaluate(() => {
    const tree = document.querySelector(".explorer-tree");
    const active = document.activeElement;
    return {
      activeIndex: active?.classList.contains("explorer-row") ? Number(active.dataset.index) : null,
      activeFocused: Boolean(active?.classList.contains("is-focused")),
      tabStops: tree.querySelectorAll('.explorer-row[tabindex="0"]').length,
      focusedRows: tree.querySelectorAll(".explorer-row.is-focused").length,
      rowAnimations: tree.getAnimations({ subtree: true }).filter((a) => a.id === "explorer-row-presence" || a.id === "explorer-row-slide").length,
    };
  });
  check(
    "tree keyboard: arrows move focus without triggering row motion",
    Number.isInteger(keyboardStart) && keyboard.activeIndex === keyboardStart + 2 && keyboard.activeFocused && keyboard.tabStops === 1 && keyboard.focusedRows === 1 && keyboard.rowAnimations === 0,
    JSON.stringify({ keyboardStart, ...keyboard }),
  );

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
  // Reordering is pointer-driven (TabBar + tabMotion.ts), not HTML5 drag and
  // drop: the Tauri WKWebView's native drop handler swallows HTML5 drags, so
  // no tab carries a draggable attribute and a real mouse drag must reorder.
  check("tab open: settles visible, no HTML5 drag source", openTab200.opacity === 1 && openTab200.draggable === null, JSON.stringify(openTab200));
  const dragTabs = page.locator(".tabbar__track > [data-tab-id]");
  const dragCount = await dragTabs.count();
  const orderBefore = await dragTabs.evaluateAll((tabs) => tabs.map((tab) => tab.dataset.tabId));
  const firstTab = dragCount >= 2 ? await dragTabs.nth(0).boundingBox() : null;
  const secondTab = dragCount >= 2 ? await dragTabs.nth(1).boundingBox() : null;
  if (firstTab && secondTab) {
    const start = { x: firstTab.x + firstTab.width / 2, y: firstTab.y + firstTab.height / 2 };
    const end = { x: secondTab.x + secondTab.width / 2 + 20, y: secondTab.y + secondTab.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) await page.mouse.move(start.x + ((end.x - start.x) * step) / 8, start.y);
    await page.mouse.up();
    await page.waitForTimeout(300);
  }
  const orderAfter = await dragTabs.evaluateAll((tabs) => tabs.map((tab) => tab.dataset.tabId));
  check(
    "tab drag: a real pointer drag reorders",
    Boolean(firstTab && secondTab) && orderAfter.length === orderBefore.length && orderAfter.join() !== orderBefore.join(),
    JSON.stringify({ tabs: orderBefore.length, orderBefore, orderAfter }),
  );

  // Close: the store drops the tab at once; a ghost copy fades where it was
  // and the neighbours FLIP into the gap (tabMotion.ts). No width collapse.
  const closingTab = page.locator(".tabbar__tab").last();
  await closingTab.hover();
  const closeTabFrames = await captureFrozen(page, "tab-close", {
    trigger: () => closingTab.locator(".tabbar__close").click(),
    selectors: [".tabbar__ghost"],
    advance: { 60: 40, 200: 180 },
    probe: (target) =>
      target.evaluate(() => {
        const ghost = document.querySelector(".tabbar__ghost");
        return {
          count: document.querySelectorAll(".tabbar__tab").length,
          ghost: Boolean(ghost),
          width: ghost ? Math.round(ghost.getBoundingClientRect().width) : null,
          opacity: ghost ? Number(getComputedStyle(ghost).opacity) : null,
        };
      }),
  });
  const closeTab0 = closeTabFrames.find((frame) => frame.frame === 0)?.data;
  const closeTab60 = closeTabFrames.find((frame) => frame.frame === 60)?.data;
  const closeTab200 = closeTabFrames.find((frame) => frame.frame === 200)?.data;
  check("tab close: store removes the tab at once", closeTab0.count === tabCountBefore, JSON.stringify(closeTab0));
  check("tab close: ghost keeps its width and fades", closeTab0.ghost && closeTab60.ghost && closeTab60.width > closeTab0.width * 0.8 && closeTab60.opacity < 1, JSON.stringify(closeTab60));
  check("tab close: ghost gone after the beat", closeTab200.ghost === false, JSON.stringify(closeTab200));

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
  // Frames are seeked, not waited for, so wall-clock time between captures
  // says nothing about the app (it only measured screenshot latency).
  check("sidebar switch: search pane animates", search60.animations > 0, JSON.stringify({ animations: search60.animations, wallClock: search60.wallClock }));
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

  // 2f. Terminal drawer - fixed-height frame, the layer slides up (transform
  // only, drawerMotion.ts); the frame is display:none after the exit.
  const statusbarBefore = await boxOf(page, ".statusbar");
  const terminalButton = page.locator(".activity-rail__group--bottom .lm-icon-btn").first();
  const terminalProbe = (target) =>
    target.evaluate(() => {
      const terminal = document.querySelector(".app-terminal");
      const layer = document.querySelector(".app-terminal__layer");
      const shown = Boolean(terminal) && getComputedStyle(terminal).display !== "none";
      const height = shown ? Math.round(terminal.getBoundingClientRect().height) : 0;
      const ty = layer ? new DOMMatrixReadOnly(getComputedStyle(layer).transform).m42 : 0;
      return { exists: Boolean(terminal), shown, height, slide: height ? Math.round((ty / height) * 100) / 100 : null };
    });
  const terminalOpenFrames = await captureFrozen(page, "terminal-open", {
    trigger: () => terminalButton.click(),
    selectors: [".app-terminal__layer"],
    probe: terminalProbe,
  });
  const terminalOpen = terminalOpenFrames.map((frame) => frame.data);
  check(
    "terminal open: full height at once, layer slides up from the status bar",
    terminalOpen[0].height > 200 && terminalOpen[0].slide > 0.9 && terminalOpen[1].slide < terminalOpen[0].slide && terminalOpen[3].slide === 0 &&
      terminalOpen.every((frame) => frame.height === terminalOpen[0].height),
    JSON.stringify(terminalOpen),
  );
  await page.waitForTimeout(450);
  const terminalSettled = await boxOf(page, ".app-terminal");
  check("terminal open: settles at 260px", near(terminalSettled.h, 260, 2), JSON.stringify(terminalSettled));

  const terminalCloseFrames = await captureFrozen(page, "terminal-close", {
    trigger: () => terminalButton.click(),
    selectors: [".app-terminal__layer"],
    advance: { 200: 220 },
    probe: terminalProbe,
  });
  const terminalClose = terminalCloseFrames.map((frame) => frame.data);
  check(
    "terminal close: layer slides down, then the mounted panel is hidden, not destroyed",
    terminalClose[0].shown && terminalClose[1].slide > terminalClose[0].slide && terminalClose[3].shown === false && terminalClose[3].exists === true,
    JSON.stringify(terminalClose),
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
  // Unmount follows the exit's finish (usePresence + ref), which a frozen clock
  // never delivers; captureFrozen resumes and lets it finish first.
  check("palette close: unmounted after the exit finishes", (await page.locator(".palette-layer").count()) === 0, "");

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
          step: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-stagger-step")),
          sectionNames: Array.from(document.querySelectorAll(".lm-modal .settings-section")).map((section) => getComputedStyle(section).animationName),
          sectionDelays: Array.from(document.querySelectorAll(".lm-modal .settings-section")).map((section) => getComputedStyle(section).animationDelay),
        };
      }),
  });
  const settings0 = settingsFrames.find((frame) => frame.frame === 0)?.data;
  const settings60 = settingsFrames.find((frame) => frame.frame === 60)?.data;
  check("settings open: modal starts transparent", settings0.exists && settings0.modalOpacity < 0.3, JSON.stringify(settings0));
  // settings.css: delay = min(index, 5) x --motion-stagger-step (12ms), in DOM order.
  const settingsExpected = settings60.sectionDelays.map((_, index) => Math.min(index, 5) * settings60.step / 1000 + "s");
  check(
    "settings open: sections stagger in order, capped at 5 steps",
    settings60.step === 12 && settings60.sectionDelays.length >= 4 && settings60.sectionNames.every((name) => name === "settings-section-in") && settings60.sectionDelays.join(",") === settingsExpected.join(","),
    JSON.stringify({ delays: settings60.sectionDelays, expected: settingsExpected }),
  );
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
  check("settings close: unmounted after the exit finishes", (await page.locator(".lm-modal-layer").count()) === 0, "");

  // 2i. Outline panel - fixed-width frame, the layer slides in from the window
  // edge (transform only); unmounted after the exit. Inset, not overlay: its
  // panel is translucent, so the layer never passes over the document card.
  const outlineButton = page.locator('.titlebar [data-panel-toggle="outline"]');
  const outlineProbe = (target) =>
    target.evaluate(() => {
      const outline = document.querySelector(".app-outline");
      const layer = document.querySelector(".app-outline__layer");
      const width = outline ? Math.round(outline.getBoundingClientRect().width) : 0;
      const tx = layer ? new DOMMatrixReadOnly(getComputedStyle(layer).transform).m41 : 0;
      const mainRight = Math.round(document.querySelector(".app-main").getBoundingClientRect().right);
      const layerLeft = layer ? Math.round(layer.getBoundingClientRect().left) : null;
      return { exists: Boolean(outline), closing: outline ? outline.classList.contains("is-closing") : false, width, slide: width ? Math.round((tx / width) * 100) / 100 : null, clear: layerLeft === null || layerLeft >= mainRight };
    });
  const outlineCloseFrames = await captureFrozen(page, "outline-close", {
    trigger: () => outlineButton.click(),
    selectors: [".app-outline__layer"],
    advance: { 200: 220 },
    probe: outlineProbe,
  });
  const outlineClose = outlineCloseFrames.map((frame) => frame.data);
  check("outline close: layer slides out at full width, then unmounts", outlineClose[0].width > 100 && outlineClose[1].width === outlineClose[0].width && outlineClose[1].slide > outlineClose[0].slide && outlineClose[3].exists === false, JSON.stringify(outlineClose));
  check("outline close: never covers the document card", outlineClose.every((frame) => frame.clear), JSON.stringify(outlineClose));
  const outlineOpenFrames = await captureFrozen(page, "outline-open", {
    trigger: () => outlineButton.click(),
    selectors: [".app-outline__layer"],
    probe: outlineProbe,
  });
  const outlineOpen = outlineOpenFrames.map((frame) => frame.data);
  check("outline open: full width at once, layer slides in from the edge", outlineOpen[0].width > 100 && outlineOpen[0].slide > 0.9 && outlineOpen[2].slide < outlineOpen[0].slide && outlineOpen[3].slide === 0, JSON.stringify(outlineOpen));
  check("outline open: never covers the document card", outlineOpen.every((frame) => frame.clear), JSON.stringify(outlineOpen));

  // 2j. Theme crossfade class is applied to chrome, then removed.
  // A class observer records when the crossfade class comes and goes, so the
  // check does not depend on sampling inside its short life.
  const themeBefore = await page.evaluate(() => {
    const root = document.documentElement;
    const log = (window.__crossfade = { added: null, removed: null, theme: null, rowTransition: null });
    const started = performance.now();
    new MutationObserver(() => {
      const on = root.classList.contains("lm-theme-transition");
      if (on && log.added === null) {
        log.added = performance.now() - started;
        log.theme = root.dataset.theme;
        log.rowTransition = getComputedStyle(document.querySelector(".explorer-row")).transitionDuration;
      } else if (!on && log.added !== null && log.removed === null) log.removed = performance.now() - started;
    }).observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return root.dataset.theme;
  });
  await page.locator('.activity-rail [data-action="cycle-theme"]').click();
  await page.waitForFunction(() => window.__crossfade.removed !== null, null, { timeout: 3000 }).catch(() => {});
  const log = await page.evaluate(() => ({ ...window.__crossfade, themeNow: document.documentElement.dataset.theme }));
  const crossfadeActive = { theme: log.themeNow, crossfade: log.added !== null, rowTransition: log.rowTransition, addedMs: log.added, removedMs: log.removed };
  // Still on 540 ms after the click was the old failure condition; keep it.
  const crossfadeDone = log.removed === null || log.removed - log.added > 540;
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
      step: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-stagger-step")),
      title: style(".welcome-title"),
      sub: style(".welcome-sub"),
      recent: style(".welcome-recent-item"),
      eyebrow: style(".welcome-eyebrow"),
    };
  });
  if (shotsEnabled) await page.screenshot({ path: outDir + "/welcome-stagger.png" });
  check(
    "welcome: content reveals in a top-down stagger",
    // n x --motion-stagger-step (12ms): eyebrow 0, title 1, sub 2, first recent item 4.
    welcome.step === 12 &&
      [welcome.eyebrow, welcome.title, welcome.sub, welcome.recent].every((item) => item?.name === "lm-reveal") &&
      welcome.eyebrow.delay === "0s" && welcome.title.delay === "0.012s" && welcome.sub.delay === "0.024s" && welcome.recent.delay === "0.048s",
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
      leaving: document.querySelectorAll(".explorer-row.is-leaving").length,
      hasArchitecture: Array.from(document.querySelectorAll(".explorer-row")).some((row) => row.textContent?.includes("architecture.md")),
    };
    const examples = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "examples");
    examples.click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const demo = Array.from(document.querySelectorAll(".explorer-row")).find((row) => row.textContent === "demo.ipynb");
    out.expand = {
      found: Boolean(demo),
      opacity: demo ? getComputedStyle(demo).opacity : null,
      rowAnimations: document.querySelector(".explorer-tree").getAnimations({ subtree: true }).filter((a) => a.id === "explorer-row-presence" || a.id === "explorer-row-slide").length,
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
  check("reduced motion: tree collapse is instant", reduced.collapse.leaving === 0 && reduced.collapse.hasArchitecture === false, JSON.stringify(reduced.collapse));
  check("reduced motion: expanded children appear at opacity 1", reduced.expand.found === true && reduced.expand.opacity === "1" && reduced.expand.rowAnimations === 0, JSON.stringify(reduced.expand));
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
    return {
      leaving: document.querySelectorAll(".explorer-row.is-leaving").length,
      hasArchitecture: Array.from(document.querySelectorAll(".explorer-row")).some((row) => row.textContent?.includes("architecture.md")),
    };
  });
  check("in-app reduce motion sets data-reduce-motion", reduceFlag === "true", String(reduceFlag));
  check("in-app reduce motion makes tree collapse instant", instant.leaving === 0 && instant.hasArchitecture === false, JSON.stringify(instant));
  await context.close();
}

await browser.close();

report.checks = checks;
report.failures = failures;
if (shotsEnabled) await writeFile(outDir + "/report.json", JSON.stringify({ generatedAt: new Date().toISOString(), checks, frames: report.frames, viewport: report.viewport }, null, 2));

console.log("");
console.log("checks: " + (checks.length - failures.length) + "/" + checks.length + " passed");
if (shotsEnabled) console.log("frames + screenshots: " + outDir + "/ (report.json included)");
if (failures.length) {
  console.log("");
  console.log("FAILURES:");
  for (const failure of failures) console.log("  - " + failure);
  process.exitCode = 1;
}