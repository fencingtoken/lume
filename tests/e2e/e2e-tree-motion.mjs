// File-tree expand/collapse motion and virtualization (docs/MOTION.md, "File tree").
// Asserts the shape of the motion, not its timing: rows below a toggled folder
// slide monotonically through several positions (no 30px steps), the store
// changes at once, leaving rows stay bounded by the viewport and go in one
// commit, a re-click mid-collapse re-opens, and reduced motion is instant.
// Virtualization: the DOM holds a bounded window of rows, scroll anchoring
// keeps the reader's row in place, keyboard and ARIA work through the data.
import { animationsDone, baseUrl, frames, getBrowser, quiet, until, gotoApp } from "./harness.mjs";

const results = [];
const errors = [];
const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 1300 } });
page.on("pageerror", (error) => errors.push(String(error)));

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};

const row = (rel) => page.locator('.explorer-tree [data-rel="' + rel + '"]');
const isOpen = async (rel) => (await row(rel).getAttribute("aria-expanded")) === "true";
async function setOpen(rel, open) {
  if ((await isOpen(rel)) === open) return;
  await row(rel).locator(".explorer-name").click();
  await until(async () => assert((await isOpen(rel)) === open, "toggle " + rel));
  await animationsDone(page);
}

// Clicks `rel` and samples the top of `belowRel` on every frame for 320ms,
// plus the state on the first frame after the click.
async function toggleAndTrace(rel, belowRel) {
  const handle = page.evaluate(
    ({ belowRel, rel }) =>
      new Promise((done) => {
        const tree = document.querySelector(".explorer-tree");
        const ys = [];
        let first = null;
        let start = null;
        // The row toggles on click. Playwright sends the press and the release
        // as separate inputs, and a loaded machine can paint frames between
        // them, so the trace starts at the click itself, not at pointerdown.
        window.addEventListener("click", () => (start = performance.now()), { capture: true, once: true });
        const tick = () => {
          const below = tree.querySelector('[data-rel="' + belowRel + '"]');
          const y = below ? Math.round(below.getBoundingClientRect().top * 10) / 10 : null;
          // Keep one frame from before the click as the starting position.
          if (start === null) ys.splice(0, ys.length, y);
          else ys.push(y);
          if (start !== null && first === null) {
            first = {
              children: tree.querySelectorAll('[data-rel^="' + rel + '/"]').length,
              ghosts: tree.querySelectorAll(".explorer-row.is-leaving").length,
            };
          }
          if (start === null || performance.now() - start < 320) requestAnimationFrame(tick);
          else done({ ys, first, ghostsAfter: tree.querySelectorAll(".explorer-row.is-leaving").length });
        };
        requestAnimationFrame(tick);
      }),
    { belowRel, rel },
  );
  await row(rel).locator(".explorer-name").click();
  return handle;
}

// Row tops can land on sub-pixel offsets (716.7 vs 717) under load; allow 1px.
const travelled = (delta, expected) => Math.abs(delta - expected) <= 1;

function smooth(ys, direction, minPositions = 4) {
  const values = ys.filter((y) => y !== null);
  for (let i = 1; i < values.length; i += 1) {
    assert(Math.sign(values[i] - values[i - 1]) !== -direction, "below row moved backwards: " + values.join(","));
  }
  const distinct = new Set(values).size;
  assert(distinct >= minPositions, "below row stepped instead of sliding (" + distinct + " positions): " + values.join(","));
  return values;
}

// Motion budgets are measured: let the startup burst end first.
await gotoApp(page, baseUrl + "/?bigtree=1&lang=en", { quietMs: 250 });
await quiet(page);
await page.waitForSelector('.explorer-tree [data-rel="examples"]');
await setOpen("examples", true);

await step("collapse: store updates at once, rows below slide up, copies leave in one commit", async () => {
  const trace = await toggleAndTrace("examples", "media");
  assert(trace.first.children === 0, "children still in the tree after the commit: " + trace.first.children);
  assert(trace.first.ghosts === 3, "expected 3 leaving copies, got " + trace.first.ghosts);
  const ys = smooth(trace.ys, -1);
  assert(travelled(ys[0] - ys[ys.length - 1], 90), "below row did not travel 3 rows: " + ys.join(","));
  assert(trace.ghostsAfter === 0, "leaving copies still mounted after 320ms");
});

await step("expand: rows below slide down symmetrically", async () => {
  const trace = await toggleAndTrace("examples", "media");
  assert(trace.first.children === 3, "children missing after the commit");
  const ys = smooth(trace.ys, 1);
  assert(travelled(ys[ys.length - 1] - ys[0], 90), "below row did not travel 3 rows: " + ys.join(","));
});

await step("re-click mid-collapse re-opens the folder", async () => {
  await animationsDone(page);
  await row("examples").locator(".explorer-name").click();
  await row("examples").locator(".explorer-name").click({ delay: 0 });
  await until(async () => assert(await isOpen("examples"), "folder not reopened"));
  await until(async () => assert((await page.locator(".explorer-row.is-leaving").count()) === 0, "leaving rows left behind"));
  assert((await page.locator('.explorer-tree [data-rel^="examples/"]').count()) === 3, "children not back");
});

await step("big folder: copies bounded by the viewport and gone within 320ms", async () => {
  await setOpen("bulk", true);
  const trace = await toggleAndTrace("bulk", "config");
  assert(trace.first.ghosts > 0 && trace.first.ghosts <= 50, "leaving copies not viewport-bounded: " + trace.first.ghosts);
  // Unmounting ~1300 rows is one long commit; under a busy e2e pool it can
  // swallow most slide frames, so only the direction is asserted here.
  smooth(trace.ys, -1, 2);
  assert(trace.ghostsAfter === 0, "leaving copies still mounted");
});

const store = () =>
  page.evaluate(async () => {
    const url = performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => name.includes("/src/store/appStore.ts")) ?? "/src/store/appStore.ts";
    window.__lumeStore = (await import(url)).useAppStore;
  });

await step("virtualized: a 1,300-row folder keeps the DOM to a bounded window", async () => {
  await setOpen("bulk", true);
  const info = await page.evaluate(() => {
    const tree = document.querySelector(".explorer-tree");
    const child = tree.querySelector('[data-rel^="bulk/"]');
    return {
      dom: tree.querySelectorAll(".explorer-row").length,
      height: parseFloat(tree.querySelector(".explorer-tree-spacer").style.height),
      setsize: Number(child?.getAttribute("aria-setsize")),
      level: Number(child?.getAttribute("aria-level")),
      pos: Number(child?.getAttribute("aria-posinset")),
    };
  });
  assert(info.height >= 1300 * 30, "spacer does not span every row: " + info.height);
  assert(info.dom < 300, "DOM rows not bounded: " + info.dom);
  assert(info.setsize >= 1300 && info.level === 2 && info.pos === 1, "aria set/level/pos wrong: " + JSON.stringify(info));
});

await step("keyboard: End reaches the last row through the data; focus is a roving tab stop", async () => {
  await row("bulk").locator(".explorer-name").click();
  await page.keyboard.press("End");
  const info = await until(async () => {
    const value = await page.evaluate(() => {
      const tree = document.querySelector(".explorer-tree");
      const active = document.activeElement;
      const box = active.getBoundingClientRect();
      const view = tree.getBoundingClientRect();
      return {
        rel: active.dataset.rel,
        focused: active.classList.contains("is-focused"),
        tabStops: tree.querySelectorAll('[tabindex="0"]').length,
        inView: box.top >= view.top - 1 && box.bottom <= view.bottom + 1,
      };
    });
    assert(value.rel && value.focused && value.inView, "End did not focus a visible last row: " + JSON.stringify(value));
    return value;
  });
  assert(info.tabStops === 1, "expected one tab stop, got " + info.tabStops);
  await page.keyboard.press("Home");
  await until(async () => assert((await page.evaluate(() => document.activeElement.dataset.rel)) === "archives", "Home"));
});

await step("scroll anchoring: a folder opening above the viewport keeps the reader's row in place", async () => {
  await store();
  await setOpen("bulk", true);
  await page.evaluate(() => (document.querySelector(".explorer-tree").scrollTop = 12000));
  // The window follows the scroll event on the next frame.
  await frames(page, 3);
  const probe = () =>
    page.evaluate(() => {
      const tree = document.querySelector(".explorer-tree");
      const top = tree.getBoundingClientRect().top;
      const rows = [...tree.querySelectorAll(".explorer-row[data-rel]")].filter((el) => el.getBoundingClientRect().top >= top + 30);
      rows.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      return { rel: rows[0].dataset.rel, y: rows[0].getBoundingClientRect().top };
    });
  const before = await probe();
  await page.evaluate(() => {
    const state = window.__lumeStore.getState();
    const key = Object.keys(state.expanded).find((name) => state.expanded[name].includes("bulk"));
    state.setExpanded(key, [...state.expanded[key], "assets", "docs"].filter((v, i, all) => all.indexOf(v) === i));
  });
  await frames(page, 3);
  const after = await page.evaluate((rel) => document.querySelector('.explorer-tree [data-rel="' + rel + '"]')?.getBoundingClientRect().top ?? null, before.rel);
  assert(after !== null && Math.abs(after - before.y) <= 1, "reader's row moved: " + before.rel + " " + before.y + " -> " + after);
  await page.evaluate(() => (document.querySelector(".explorer-tree").scrollTop = 0));
  await frames(page, 3);
  await setOpen("bulk", false);
});

await step("reduced motion: collapse is instant", async () => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await setOpen("examples", true);
  const trace = await toggleAndTrace("examples", "media");
  assert(trace.first.ghosts === 0, "leaving copies under reduced motion");
  const ys = trace.ys.filter((y) => y !== null);
  assert(new Set(ys.slice(1)).size === 1, "below row animated under reduced motion: " + ys.join(","));
  await page.emulateMedia({ reducedMotion: "no-preference" });
});

await browser.close();
if (errors.length) console.log("page errors:", errors.join(" | "));
const failed = results.filter((item) => !item.ok);
console.log(results.length - failed.length + "/" + results.length + " passed");
if (failed.length || errors.length) process.exit(1);
