// File-tree expand/collapse motion (docs/MOTION.md, "File tree").
// Asserts the shape of the motion, not its timing: rows below a toggled folder
// slide monotonically through several positions (no 30px steps), the store
// changes at once, leaving copies stay bounded by the viewport and go in one
// commit, a re-click mid-collapse re-opens, and reduced motion is instant.
import { animationsDone, baseUrl, getBrowser, quiet, until } from "./harness.mjs";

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
        window.addEventListener("pointerdown", () => (start = performance.now()), { capture: true, once: true });
        const tick = () => {
          const below = tree.querySelector('[data-rel="' + belowRel + '"]');
          const y = below ? Math.round(below.getBoundingClientRect().top * 10) / 10 : null;
          // Keep one frame from before the click as the starting position.
          if (start === null) ys.splice(0, ys.length, y);
          else ys.push(y);
          if (start !== null && first === null) {
            first = {
              children: tree.querySelectorAll('[data-rel^="' + rel + '/"]').length,
              ghosts: tree.querySelectorAll(".explorer-ghosts .is-leaving").length,
            };
          }
          if (start === null || performance.now() - start < 320) requestAnimationFrame(tick);
          else done({ ys, first, ghostsAfter: tree.querySelectorAll(".explorer-ghosts").length });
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

await page.goto(baseUrl + "/?bigtree=1&lang=en", { waitUntil: "networkidle" });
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
  await until(async () => assert((await page.locator(".explorer-ghosts").count()) === 0, "copies left behind"));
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
