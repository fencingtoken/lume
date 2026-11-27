// Tab bar + split view motion (motion-tabs) — browser mock coverage.
//
// State first, visuals after: a close/reorder/select/keep/split change lands in
// the store at once, and the motion only catches up (close ghost + neighbour
// FLIP, drag make-way, indicator slide, kept-label crossfade, split pane
// enter/exit). Reduced motion draws none of it.
//
// The drag cases drive page.mouse like a reader would: the gesture is pointer
// driven (pointerdown/move/up), not HTML5 drag and drop, so Chromium and
// WebKit exercise the same path the desktop WKWebView runs.
//
// Run with a dev server: LUME_URL=http://127.0.0.1:5189 node tests/e2e/e2e-tab-motion.mjs
import { animationsDone, baseUrl, frames, getBrowser, quiet, until, gotoApp } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));
// The app imports the store with an HMR timestamp; import that same module.
// The fallback is absolute: WebKit resolves import() in an init script
// against the script's own URL, not the page's.
await page.addInitScript(() => {
  window.__store = () => window.__lumeE2e.module("appStore");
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
  // Motion budgets are measured: let the startup burst end first.
  await gotoApp(page, baseUrl + "/?scene=docs&theme=ink&lang=en", { quietMs: 250 });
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

const trackBox = () =>
  page.evaluate(() => {
    const rect = document.querySelector(".tabbar__track").getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
  });

/**
 * A real pointer drag: page.mouse down, a path of moves, release. The pause
 * between steps is deliberate pacing — the gesture must span frames like a
 * reader's hand so the make-way animation and auto-scroll are under test.
 */
async function pointerDrag(from, to, { steps = 14, pause = 10 } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let index = 1; index <= steps; index += 1) {
    await page.mouse.move(from.x + ((to.x - from.x) * index) / steps, from.y + ((to.y - from.y) * index) / steps);
    await page.waitForTimeout(pause);
  }
}

const dragState = () =>
  page.evaluate(() => {
    const track = document.querySelector(".tabbar__track");
    const tabs = Array.from(track.querySelectorAll(":scope > [data-tab-id]"));
    const offset = (tab) => (tab.style.translate || "").split(" ").map((value) => parseFloat(value) || 0);
    return {
      reordering: track.classList.contains("is-reordering"),
      dragging: track.classList.contains("is-dragging"),
      shifted: tabs.filter((tab) => offset(tab).some((value) => Math.abs(value) > 0.5)).length,
      vertical: tabs.filter((tab) => Math.abs(offset(tab)[1] ?? 0) > 0.5).length,
      source: document.querySelector(".tabbar__tab.is-drag-source")?.dataset.tabId ?? null,
      userSelect: getComputedStyle(track).userSelect,
      tooltips: tabs.filter((tab) => tab.hasAttribute("title")).length,
      draggable: tabs.filter((tab) => tab.hasAttribute("draggable")).length,
      order: tabs.map((tab) => tab.dataset.tabId),
    };
  });

/**
 * Watches the tab's own CSS transitions, so the cancel case can prove the
 * dragged tab slides home instead of jumping. The `transitionrun` event is
 * used rather than a rAF frame probe: under load a frame can be more than the
 * whole --motion-tab-slide apart, and a 160 ms transition can start and finish
 * between two sampled frames.
 */
async function watchSlideBack(tabId) {
  await page.evaluate((id) => {
    window.__tabSlideBack = false;
    const onTransition = (event) => {
      if (event.propertyName !== "translate") return;
      const tab = event.target?.closest?.("[data-tab-id]");
      if (tab?.dataset.tabId === id) window.__tabSlideBack = true;
    };
    document.addEventListener("transitionrun", onTransition, true);
    document.addEventListener("transitionstart", onTransition, true);
    window.__tabSlideWatchOff = () => {
      document.removeEventListener("transitionrun", onTransition, true);
      document.removeEventListener("transitionstart", onTransition, true);
    };
  }, tabId);
}

/** Resolves when the bar has no drag classes or offsets left. */
async function dragSettled(label) {
  await until(async () => {
    const settled = await dragState();
    assert(!settled.reordering && !settled.dragging && settled.shifted === 0, label + ": " + JSON.stringify(settled));
  }, { timeout: 2000 });
}

await step("close: the store drops the tab at once; a ghost fades while neighbours FLIP", async () => {
  await setup();
  const before = await ids();
  await activate(before[2]);
  await animationsDone(page);
  const probe = await page.evaluate(async (victim) => {
    const { useAppStore } = await window.__store();
    const node = Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]")).find((item) => item.dataset.tabId === victim);
    let removedAt = -1;
    let removed;
    const gone = new Promise((done) => (removed = done));
    const started = performance.now();
    const off = useAppStore.subscribe((state) => {
      if (removedAt < 0 && !state.tabs.some((tab) => tab.id === victim)) {
        removedAt = performance.now() - started;
        removed();
      }
    });
    node.querySelector(".tabbar__close").click();
    // closeTab is async (a dirty tab asks first). Read in the task of the
    // removal commit (one microtask after the store update): the ghost goes
    // 120 ms after its first frame, and a loaded machine can take that long
    // to paint one.
    await Promise.race([gone, new Promise((done) => setTimeout(done, 1000))]);
    await Promise.resolve();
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

await step("drag reorder: a real pointer drag follows, makes way and commits once", async () => {
  await setup();
  const before = await ids();
  await activate(before[2]);
  await animationsDone(page);
  // Performance: the gesture may only write transforms that changed; the
  // long-task timeline records any frame the drag blocked (WebKit has none).
  await page.evaluate(() => {
    window.__longTasks = [];
    window.__longTaskObserver = null;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__longTasks.push(Math.round(entry.duration));
      });
      observer.observe({ type: "longtask", buffered: false });
      window.__longTaskObserver = observer;
    } catch {
      // No long-task timeline on this engine: the assertion below is skipped.
    }
  });
  const from = await tabBox(before[2]);
  const to = await tabBox(before[4]);
  const end = { x: to.x + 21, y: to.y };
  const halfX = from.x + (end.x - from.x) / 2;
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let index = 1; index <= 7; index += 1) await page.mouse.move(from.x + ((halfX - from.x) * index) / 7, from.y);
  const mid = await dragState();
  const half = await page.evaluate(
    (id) => parseFloat(Array.from(document.querySelectorAll(".tabbar__tab")).find((item) => item.dataset.tabId === id).style.translate) || 0,
    before[2],
  );
  for (let index = 1; index <= 7; index += 1) await page.mouse.move(halfX + ((end.x - halfX) * index) / 7, end.y);
  const during = await dragState();
  const followed = await page.evaluate(
    (id) => parseFloat(Array.from(document.querySelectorAll(".tabbar__tab")).find((item) => item.dataset.tabId === id).style.translate) || 0,
    before[2],
  );
  assert(mid.reordering && mid.dragging, "pointer moves past the threshold did not start a drag: " + JSON.stringify(mid));
  assert(mid.source === before[2], "the wrong tab is dragged: " + mid.source);
  assert(mid.shifted >= 2, "neighbours did not make way: " + JSON.stringify(mid));
  assert(mid.userSelect === "none" && mid.tooltips === 0, "drag did not suppress text selection or tooltips: " + JSON.stringify(mid));
  assert(mid.draggable === 0 && during.draggable === 0, "a tab still advertises HTML5 dragging: " + JSON.stringify(during));
  // The dragged tab tracks the pointer one-for-one.
  const travel = end.x - halfX;
  assert(Math.abs(followed - half - travel) < 3, "the dragged tab does not follow the pointer: " + (followed - half) + "px for " + travel + "px");
  await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    window.__orderCommits = 0;
    window.__orderOff = useAppStore.subscribe((state, prev) => {
      if (state.tabs.map((item) => item.id).join() !== prev.tabs.map((item) => item.id).join()) window.__orderCommits += 1;
    });
  });
  await page.mouse.up();
  const after = await until(async () => {
    const list = await ids();
    assert(list.indexOf(before[2]) === 4, "dropped at " + list.indexOf(before[2]) + " of " + JSON.stringify(list.map((id) => id.split("/").pop())));
    return list;
  }, { timeout: 2000 });
  const commits = await page.evaluate(() => {
    window.__orderOff?.();
    return window.__orderCommits;
  });
  assert(commits === 1, "the drop changed the tab order " + commits + " times");
  // Let the long-task observer deliver the entries queued for this gesture.
  await frames(page, 2);
  const perf = await page.evaluate(() => {
    window.__longTaskObserver?.disconnect();
    return { supported: Boolean(window.__longTaskObserver), tasks: window.__longTasks ?? [] };
  });
  const worst = perf.tasks.length ? Math.max(...perf.tasks) : 0;
  assert(!perf.supported || worst < 120, "the drag blocked a frame for " + worst + " ms: " + JSON.stringify(perf.tasks));
  console.log("INFO drag long tasks: " + JSON.stringify(perf));
  await dragSettled("the drag state survived the drop");
});

await step("drag threshold: a press with a few pixels of tremor is still a click", async () => {
  await setup();
  const before = await ids();
  await activate(before[2]);
  await animationsDone(page);
  const target = await tabBox(before[5]);
  await page.mouse.move(target.x, target.y);
  await page.mouse.down();
  for (const [dx, dy] of [[1, 0], [2, 1], [0, 2]]) await page.mouse.move(target.x + dx, target.y + dy);
  const during = await dragState();
  assert(!during.reordering && !during.dragging, "a 2px tremor started a drag: " + JSON.stringify(during));
  await page.mouse.up();
  const active = await until(
    async () => {
      const current = await page.evaluate(async () => (await window.__store()).useAppStore.getState().activeTabId);
      assert(current === before[5], "a press within the threshold no longer selects its tab (active " + current + ")");
      return current;
    },
    { timeout: 2000 },
  );
  assert(active === before[5], "a press within the threshold no longer selects its tab");
  await until(async () => assert((await ids()).join() === before.join(), "a press within the threshold reordered the tabs"));
  assert((await dragState()).shifted === 0, "a press within the threshold left drag offsets behind");
});

await step("drag cancel: Escape abandons the reorder and slides the tabs home", async () => {
  await setup();
  const before = await ids();
  await activate(before[2]);
  await animationsDone(page);
  const from = await tabBox(before[2]);
  const to = await tabBox(before[4]);
  await watchSlideBack(before[2]);
  await pointerDrag(from, { x: to.x + 21, y: to.y });
  const during = await dragState();
  assert(during.reordering && during.shifted >= 2, "the drag did not start before Escape: " + JSON.stringify(during));
  await page.keyboard.press("Escape");
  const cancelled = await page.evaluate((id) => {
    const track = document.querySelector(".tabbar__track");
    const tab = Array.from(document.querySelectorAll(".tabbar__tab")).find((item) => item.dataset.tabId === id);
    return {
      reordering: track.classList.contains("is-reordering"),
      dragging: track.classList.contains("is-dragging"),
      inlineTransition: tab?.style.transition ?? null,
      translate: tab?.style.translate ?? null,
    };
  }, before[2]);
  await page.mouse.up();
  // Synchronous state only: waiting for is-reordering here would be racy under
  // load, where the 160 ms slide can finish before this round trip lands.
  assert(!cancelled.dragging, "Escape did not end the gesture: " + JSON.stringify(cancelled));
  assert(cancelled.inlineTransition === "" && cancelled.translate === "", "Escape left the dragged tab pinned: " + JSON.stringify(cancelled));
  assert((await ids()).join() === before.join(), "Escape still committed a reorder");
  await until(
    async () => assert(await page.evaluate(() => window.__tabSlideBack), "the dragged tab did not animate home"),
    { timeout: 3000 },
  );
  await dragSettled("the tabs did not slide home after Escape");
  await page.evaluate(() => window.__tabSlideWatchOff?.());
  const home = await tabBox(before[2]);
  assert(Math.abs(home.x - from.x) < 1.5, "the dragged tab did not return to its slot: " + (home.x - from.x) + "px off");
});

await step("wrap bar: a drag to the second row reorders across rows", async () => {
  await setup(18);
  await page.evaluate(async () => (await window.__store()).useAppStore.getState().updateSettings({ tabBarMode: "wrap" }));
  await page.locator(".tabbar--wrap").waitFor();
  await animationsDone(page);
  const geometry = () =>
    page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll(".tabbar__track > [data-tab-id]"));
      return tabs.map((tab) => {
        const rect = tab.getBoundingClientRect();
        return { id: tab.dataset.tabId, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, top: Math.round(tab.offsetTop) };
      });
    });
  const rows = [...new Set((await geometry()).map((item) => item.top))].sort((left, right) => left - right);
  assert(rows.length >= 2, "18 tabs did not wrap into rows: " + JSON.stringify(rows));
  const start = await geometry();
  const source = start.filter((item) => item.top === rows[0])[0];
  const secondRow = start.filter((item) => item.top === rows[1]);
  const target = secondRow[secondRow.length - 1];
  const before = await ids();
  await pointerDrag({ x: source.x, y: source.y }, { x: target.x, y: target.y }, { steps: 16, pause: 12 });
  const during = await dragState();
  assert(during.reordering && during.vertical >= 1, "the second row did not make way in both axes: " + JSON.stringify(during));
  await page.mouse.up();
  const landed = await until(
    async () => {
      const list = await ids();
      assert(list.join() !== before.join(), "the second-row drop did not reorder");
      const item = (await geometry()).find((entry) => entry.id === source.id);
      assert(item.top === rows[1], "the dragged tab did not land on the second row: " + JSON.stringify({ top: item.top, rows }));
      return item;
    },
    { timeout: 2000 },
  );
  assert(landed.top === rows[1], "the dragged tab did not land on the second row");
  await dragSettled("the wrap drag state survived the drop");
});

await step("drag auto-scroll: holding a tab at the end of the strip scrolls it", async () => {
  await setup(30);
  const box = await trackBox();
  const before = await ids();
  const first = await tabBox(before[0]);
  await page.evaluate(() => {
    document.querySelector(".tabbar__track").scrollLeft = 0;
  });
  await animationsDone(page);
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  await page.mouse.move(first.x + 24, first.y);
  await page.mouse.move(box.right - 6, first.y);
  await until(
    async () => assert((await page.evaluate(() => document.querySelector(".tabbar__track").scrollLeft)) > 120, "the strip did not auto-scroll"),
    { timeout: 2500 },
  );
  assert((await dragState()).reordering, "auto-scroll ran without a drag");
  await page.mouse.up();
  const index = await until(
    async () => {
      const list = await ids();
      assert(list.indexOf(before[0]) > 0, "the auto-scrolled drop did not reorder (index " + list.indexOf(before[0]) + ")");
      return list.indexOf(before[0]);
    },
    { timeout: 2000 },
  );
  assert(index > 0, "the auto-scrolled drop did not reorder");
  const resting = await page.evaluate(() => document.querySelector(".tabbar__track").scrollLeft);
  // Absence check: a glide runs at most --motion-tab-slide, so 300 ms is the
  // window in which a still-running auto-scroll would show up.
  await page.waitForTimeout(300);
  const later = await page.evaluate(() => document.querySelector(".tabbar__track").scrollLeft);
  assert(Math.abs(later - resting) < 2, "auto-scroll kept running after the drop: " + resting + " -> " + later);
  await dragSettled("the auto-scroll drag state survived the drop");
});

await step("select: one indicator slides to the clicked tab, then hands the highlight back", async () => {
  await setup();
  const list = await ids();
  await activate(list[1]);
  await animationsDone(page);
  // The slide lasts 160 ms; polling from Node can miss it under load, so a
  // per-frame probe in the page records it. An animation created by a commit
  // is still listed on the first frame after it, whatever that frame's delay.
  await page.evaluate(() => {
    window.__indicatorSeen = false;
    const look = () => {
      if (document.querySelector(".tabbar__indicator")?.getAnimations().some((a) => a.id === "lm-tab-indicator")) window.__indicatorSeen = true;
      else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await page.locator('.tabbar__track > [data-tab-id="' + list[5] + '"]').click({ position: { x: 20, y: 10 } });
  await until(async () => assert(await page.evaluate(() => window.__indicatorSeen), "indicator is not sliding"), { timeout: 2000 });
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
    // Same task as the commit, so the 120 ms ghost cannot be gone yet.
    await Promise.resolve();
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
  // The glide is a time-based tween: it must land on the first frame past its
  // budget however late frames arrive, so judge frame timestamps, not a sleep.
  const glide = await page.evaluate(async (first) => {
    const track = document.querySelector(".tabbar__track");
    track.scrollLeft = track.scrollWidth;
    const { useAppStore } = await window.__store();
    const began = performance.now();
    useAppStore.getState().activateTab(first);
    // This probe's frame callback runs before the glide's within a frame, so
    // it sees the position the glide wrote one frame earlier: when it first
    // reads 0, the glide was last mid-way two frames back.
    const stamps = [];
    for (;;) {
      stamps.push(await new Promise((done) => requestAnimationFrame(done)));
      const k = stamps.length - 1;
      const lastMoving = (k >= 2 ? stamps[k - 2] : began) - began;
      if (track.scrollLeft === 0) return { end: 0, lastMoving };
      if (stamps[k] - began > 3000) return { end: track.scrollLeft, lastMoving };
    }
  }, list[0]);
  assert(glide.end === 0, "first tab not scrolled into view (scrollLeft " + glide.end + ")");
  // MOTION.tabSlide is 160 ms; 40 ms covers the commit before the tween starts.
  assert(glide.lastMoving < 200, "glide was still moving " + Math.round(glide.lastMoving) + " ms after activation");
});


await step("split: the pane enters from the right, leaves as a ghost, reopening turns around", async () => {
  await setup(3);
  const opened = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    const state = useAppStore.getState();
    const readme = state.tabs.find((tab) => tab.id.endsWith("README.md"));
    state.activateTab(state.tabs.find((tab) => tab !== readme).id);
    state.openInSplit(readme.id);
    // Store updates commit in a microtask; the entrance exists from then on.
    await Promise.resolve();
    const pane = document.querySelector(".app-viewer__pane--secondary");
    const splitter = document.querySelector(".app-splitter");
    const has = (node) => Boolean(node?.getAnimations().some((a) => a.id === "lm-split-presence"));
    return { pane: has(pane), splitter: has(splitter) };
  });
  assert(opened.pane && opened.splitter, "pane/divider entrance missing: " + JSON.stringify(opened));
  await animationsDone(page);
  // Read the ghost in the same task as the closing commit: its exit lasts
  // MOTION.splitExit (120 ms) from the next frame, so a frame or a Playwright
  // round trip on a loaded machine can be longer than the whole exit.
  const closed = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    useAppStore.getState().closeSplit();
    await Promise.resolve();
    const ghost = document.querySelector(".split-ghost");
    const exit = ghost?.getAnimations().find((a) => a.id === "lm-split-presence");
    const result = {
      split: document.querySelector(".app-viewer").dataset.split,
      secondary: document.querySelectorAll(".app-viewer__pane--secondary").length,
      ghost: Boolean(ghost),
      identity: ghost ? ghost.hasAttribute("data-pane") || ghost.hasAttribute("data-tab-id") || Boolean(ghost.querySelector("[aria-label]")) : null,
      exit: Boolean(exit),
      rate: 0,
    };
    if (exit) {
      // The reference outlives the ghost's removal, so this needs no timing.
      await exit.ready;
      result.rate = exit.playbackRate;
    }
    return result;
  });
  assert(closed.split === "false" && closed.secondary === 0, "split state did not change at once");
  assert(closed.ghost && closed.identity === false, "exit ghost missing or queryable: " + JSON.stringify(closed));
  assert(closed.exit && closed.rate < 0, "ghost does not play the entrance backwards: " + JSON.stringify(closed));
  await until(async () => assert((await page.locator(".split-ghost").count()) === 0, "split ghost left behind"), { timeout: 2000 });

  // Turnaround: reopen while a ghost is part-way out. How far a real exit
  // gets before the next task depends on frame timing, so pin the ghost at a
  // known point and reopen in the same task; the entrance must resume there.
  await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    const state = useAppStore.getState();
    state.openInSplit(state.tabs.find((tab) => tab.id.endsWith("README.md")).id);
  });
  await animationsDone(page);
  const reopened = await page.evaluate(async () => {
    const { useAppStore } = await window.__store();
    useAppStore.getState().closeSplit();
    await Promise.resolve();
    const exit = document.querySelector(".split-ghost")?.getAnimations().find((a) => a.id === "lm-split-presence");
    if (!exit) return { ghostBeforeReopen: false };
    // The exit runs from 180 down to 0; 72 is 60 % of the way out.
    exit.currentTime = 72;
    const exitAt = Number(exit.currentTime);
    const state = useAppStore.getState();
    state.openInSplit(state.tabs.find((tab) => tab.id.endsWith("README.md")).id);
    await Promise.resolve();
    const pane = document.querySelector(".app-viewer__pane--secondary");
    const splitter = document.querySelector(".app-splitter");
    const entrance = pane?.getAnimations().find((a) => a.id === "lm-split-presence");
    const divider = splitter?.getAnimations().find((a) => a.id === "lm-split-presence");
    const result = {
      ghostBeforeReopen: true,
      pane: Boolean(pane),
      ghosts: document.querySelectorAll(".split-ghost").length,
      exitAt,
      enterAt: Number(entrance?.currentTime ?? -1),
      dividerAt: Number(divider?.currentTime ?? -1),
      rate: 0,
    };
    if (entrance) {
      await entrance.ready;
      result.rate = entrance.playbackRate;
    }
    return result;
  });
  assert(reopened.ghostBeforeReopen, "closing left no ghost to turn around");
  assert(reopened.pane, "split did not reopen at once");
  assert(reopened.ghosts === 0, "ghost survived the reopen");
  // The entrance continues from the ghost's position, forwards, not from 0.
  assert(
    Math.abs(reopened.enterAt - reopened.exitAt) < 0.5 && Math.abs(reopened.dividerAt - reopened.exitAt) < 0.5 && reopened.rate > 0,
    "reopen restarted instead of turning around: " + JSON.stringify(reopened),
  );
  await until(
    async () => assert((await page.locator(".app-viewer__pane--secondary").evaluate((node) => node.getAnimations().filter((a) => a.id === "lm-split-presence").length)) === 0, "entrance did not settle"),
    { timeout: 2000 },
  );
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