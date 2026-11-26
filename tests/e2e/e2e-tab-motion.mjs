// Tab bar + split view motion (motion-tabs) — browser mock coverage.
//
// State first, visuals after: a close/reorder/select/keep/split change lands in
// the store at once, and the motion only catches up (close ghost + neighbour
// FLIP, drag make-way, indicator slide, kept-label crossfade, split pane
// enter/exit). Reduced motion draws none of it.
//
// Run with a dev server: LUME_URL=http://127.0.0.1:5189 node tests/e2e/e2e-tab-motion.mjs
import { animationsDone, baseUrl, getBrowser, quiet, until } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));
// The app imports the store with an HMR timestamp; import that same module.
await page.addInitScript(() => {
  window.__store = () =>
    import(
      performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => name.includes("/src/store/appStore.ts")) ??
        "/src/store/appStore.ts"
    );
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function setup(count = 12) {
  await page.goto(baseUrl + "/?scene=docs&theme=ink&lang=en", { waitUntil: "networkidle" });
  await page.locator("[data-rel]").first().waitFor();
  await page.evaluate(
    async ({ count, atlas }) => {
      const { useAppStore } = await window.__store();
      const state = useAppStore.getState();
      for (let i = 0; i < count - 1; i++) state.openFile(atlas + "/bench/tab-" + String(i).padStart(2, "0") + ".ts", { preview: false });
      state.openFile(atlas + "/README.md", { preview: false });
    },
    { count, atlas: ATLAS },
  );
  await quiet(page, { idleMs: 150 });
  await animationsDone(page);
}
const ids = () => page.evaluate(() => Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).map((node) => node.dataset.tabId));
const activate = (id) => page.evaluate(async (tid) => (await window.__store()).useAppStore.getState().activateTab(tid), id);
const tabBox = (id) =>
  page.evaluate((tid) => {
    const node = Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).find((item) => item.dataset.tabId === tid);
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, id);

await step("close: the store drops the tab at once; a ghost fades while neighbours FLIP", async () => {
  await setup();
  const before = await ids();
  await activate(before[2]);
  await animationsDone(page);
  const probe = await page.evaluate(async (victim) => {
    const { useAppStore } = await window.__store();
    const node = Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).find((item) => item.dataset.tabId === victim);
    let removedAt = -1;
    const started = performance.now();
    const off = useAppStore.subscribe((state) => {
      if (removedAt < 0 && !state.tabs.some((tab) => tab.id === victim)) removedAt = performance.now() - started;
    });
    node.querySelector(".tabbar__close").click();
    await new Promise((done) => requestAnimationFrame(() => done()));
    off();
    const ghost = document.querySelector(".tabbar__ghost");
    const flips = Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).filter((item) =>
      item.getAnimations().some((animation) => animation.id === "lm-tab-flip"),
    ).length;
    return {
      removedAt,
      ghost: Boolean(ghost),
      ghostIdentity: ghost ? ["data-tab-id", "role", "aria-selected"].some((attr) => ghost.hasAttribute(attr)) || Boolean(ghost.querySelector(".tabbar__label, .tabbar__close")) : null,
      tabs: document.querySelectorAll(".tabbar__tab").length,
      labels: document.querySelectorAll(".tabbar__label").length,
      flips,
    };
  }, before[4]);
  assert(probe.removedAt >= 0 && probe.removedAt < 50, "store removal took " + probe.removedAt + "ms");
  assert(probe.ghost, "no leaving ghost");
  assert(probe.ghostIdentity === false, "ghost still looks like a tab to queries");
  assert(probe.tabs === before.length - 1 && probe.labels === before.length - 1, "tab/label count includes the ghost");
  assert(probe.flips >= 3, "neighbours did not FLIP (" + probe.flips + ")");
  await until(async () => assert((await page.locator(".tabbar__ghost").count()) === 0, "ghost left behind"), { timeout: 1000 });
});

await step("drag reorder: neighbours make way, the drop commits once and settles", async () => {
  await setup();
  const before = await ids();
  await activate(before[2]);
  await animationsDone(page);
  const from = await tabBox(before[2]);
  const to = await tabBox(before[4]);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(from.x + ((to.x + 20 - from.x) * i) / 12, from.y);
    await page.waitForTimeout(16);
  }
  const during = await page.evaluate(() => ({
    reordering: document.querySelector(".tabbar__track").classList.contains("is-reordering"),
    shifted: Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).filter((item) => item.style.translate).length,
  }));
  assert(during.reordering && during.shifted >= 2, "neighbours did not make way: " + JSON.stringify(during));
  // Playwright drops only when the release follows a move (no idle pause).
  await page.mouse.move(to.x + 21, from.y);
  await page.mouse.up();
  const after = await ids();
  assert(after.indexOf(before[2]) === 4, "dropped at " + after.indexOf(before[2]) + " of " + JSON.stringify(after.map((id) => id.split("/").pop())));
  await animationsDone(page);
  const settled = await page.evaluate(() => ({
    reordering: document.querySelector(".tabbar__track").classList.contains("is-reordering"),
    shifted: Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).filter((item) => item.style.translate).length,
  }));
  assert(!settled.reordering && settled.shifted === 0, "drag offsets survived the drop: " + JSON.stringify(settled));
});

await step("select: one indicator slides to the clicked tab, then hands the highlight back", async () => {
  await setup();
  const list = await ids();
  await activate(list[1]);
  await animationsDone(page);
  await page.locator('.tabbar__track > [data-tab-id="' + list[5] + '"]').click({ position: { x: 20, y: 10 } });
  await until(async () =>
    assert(
      await page.evaluate(() => Boolean(document.querySelector(".tabbar__indicator")?.getAnimations().some((a) => a.id === "lm-tab-indicator"))),
      "indicator is not sliding",
    ),
  { timeout: 1000, interval: 10 });
  await animationsDone(page);
  await until(async () => {
    const rest = await page.evaluate(() => ({
      indicating: document.querySelector(".tabbar__track").classList.contains("is-indicating"),
      display: getComputedStyle(document.querySelector(".tabbar__indicator")).display,
    }));
    assert(!rest.indicating && rest.display === "none", "indicator did not hand back: " + JSON.stringify(rest));
  }, { timeout: 1000 });
});

await step("keep: the italic label crossfades to upright", async () => {
  await setup(4);
  await page.evaluate(async (atlas) => (await window.__store()).useAppStore.getState().openFile(atlas + "/docs/architecture.md", { preview: true }), ATLAS);
  await page.locator(".tabbar__tab.is-preview").waitFor();
  await animationsDone(page);
  const labels = await page.locator(".tabbar__label").count();
  const seen = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    const state = useAppStore.getState();
    state.keepTab(state.tabs.find((tab) => tab.preview).id);
    await new Promise((done) => requestAnimationFrame(() => done()));
    return document.querySelectorAll(".tabbar__label-ghost").length;
  });
  assert(seen === 1, "no italic label ghost");
  assert((await page.locator(".tabbar__label").count()) === labels, "label count changed");
  await until(async () => assert((await page.locator(".tabbar__label-ghost").count()) === 0, "label ghost left behind"), { timeout: 1000 });
});

await step("off-screen activation glides the strip within the motion budget", async () => {
  await setup(30);
  const list = await ids();
  await activate(list[3]);
  await animationsDone(page);
  const end = await page.evaluate(async (first) => {
    const track = document.querySelector(".tabbar__track");
    track.scrollLeft = track.scrollWidth;
    const { useAppStore } = await window.__store();
    useAppStore.getState().activateTab(first);
    await new Promise((done) => setTimeout(done, 400));
    return track.scrollLeft;
  }, list[0]);
  assert(end === 0, "first tab not scrolled into view (scrollLeft " + end + ")");
});


await step("split: the pane enters from the right, leaves as a ghost, reopening turns around", async () => {
  await setup(3);
  const opened = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    const state = useAppStore.getState();
    const readme = state.tabs.find((tab) => tab.id.endsWith("README.md"));
    state.activateTab(state.tabs.find((tab) => tab !== readme).id);
    state.openInSplit(readme.id);
    await new Promise((done) => requestAnimationFrame(() => done()));
    const pane = document.querySelector(".app-viewer__pane--secondary");
    const splitter = document.querySelector(".app-splitter");
    const has = (node) => Boolean(node?.getAnimations().some((a) => a.id === "lm-split-presence"));
    return { pane: has(pane), splitter: has(splitter) };
  });
  assert(opened.pane && opened.splitter, "pane/divider entrance missing: " + JSON.stringify(opened));
  await animationsDone(page);
  const closed = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    useAppStore.getState().closeSplit();
    await new Promise((done) => requestAnimationFrame(() => done()));
    const ghost = document.querySelector(".split-ghost");
    return {
      split: document.querySelector(".app-viewer").dataset.split,
      secondary: document.querySelectorAll(".app-viewer__pane--secondary").length,
      ghost: Boolean(ghost),
      identity: ghost ? ghost.hasAttribute("data-pane") || ghost.hasAttribute("data-tab-id") || Boolean(ghost.querySelector("[aria-label]")) : null,
    };
  });
  assert(closed.split === "false" && closed.secondary === 0, "split state did not change at once");
  assert(closed.ghost && closed.identity === false, "exit ghost missing or queryable: " + JSON.stringify(closed));
  const reopened = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    const state = useAppStore.getState();
    // Mid-exit: the ghost has travelled part of the way out.
    await new Promise((done) => setTimeout(done, 60));
    const ghost = document.querySelector(".split-ghost");
    const exitAt = Number(ghost?.getAnimations().find((a) => a.id === "lm-split-presence")?.currentTime ?? -1);
    state.openInSplit(state.tabs.find((tab) => tab.id.endsWith("README.md")).id);
    await new Promise((done) => requestAnimationFrame(() => done()));
    const pane = document.querySelector(".app-viewer__pane--secondary");
    const entrance = pane?.getAnimations().find((a) => a.id === "lm-split-presence");
    return { ghosts: document.querySelectorAll(".split-ghost").length, exitAt, enterAt: Number(entrance?.currentTime ?? -1) };
  });
  // The entrance resumes near where the exit was (one frame later), not from 0.
  assert(reopened.ghosts === 0, "ghost survived the reopen");
  assert(reopened.exitAt > 0 && reopened.enterAt >= reopened.exitAt - 1, "reopen restarted instead of turning around: " + JSON.stringify(reopened));
});

await step("reduced motion: no ghosts, no FLIP, no indicator, no split ghost", async () => {
  await setup();
  await page.evaluate(async () => (await window.__store()).useAppStore.getState().updateSettings({ reduceMotion: true }));
  const list = await ids();
  const probe = await page.evaluate(async (victim) => {
    const { useAppStore } = await window.__store();
    const state = useAppStore.getState();
    const node = Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).find((item) => item.dataset.tabId === victim);
    node.querySelector(".tabbar__close").click();
    await new Promise((done) => requestAnimationFrame(() => done()));
    const flips = document.getAnimations().filter((a) => a.id === "lm-tab-flip" || a.id === "lm-tab-indicator").length;
    const ghosts = document.querySelectorAll(".tabbar__ghost").length;
    state.openInSplit(useAppStore.getState().tabs.find((tab) => tab.id.endsWith("README.md")).id);
    await new Promise((done) => requestAnimationFrame(() => done()));
    const entrance = document.getAnimations().filter((a) => a.id === "lm-split-presence").length;
    useAppStore.getState().closeSplit();
    await new Promise((done) => requestAnimationFrame(() => done()));
    return { flips, ghosts, entrance, splitGhost: document.querySelectorAll(".split-ghost").length };
  }, list[3]);
  assert(Object.values(probe).every((value) => value === 0), "reduced motion still animates: " + JSON.stringify(probe));
});

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
if (errors.length) console.log("page errors:\n" + errors.slice(0, 5).join("\n"));
process.exit(failed.length || errors.length ? 1 : 0);

