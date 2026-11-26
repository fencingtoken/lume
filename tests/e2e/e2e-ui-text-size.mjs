// Interface text size (Settings > Appearance): Small / Standard / Large set
// data-ui-text-size on the root, which rescales the --fs-* tokens and the row
// heights derived from them. Standard sets nothing. Runs on the browser mock.
import { baseUrl, getBrowser, quiet, until } from "./harness.mjs";

const results = [];
const errors = [];
const browser = await getBrowser();

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    const line = String(error).split("\n")[0];
    results.push({ name, ok: false, error: line });
    console.log("FAIL " + name + " :: " + line);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
// Records the attribute when the app first renders into #root (boot order check).
await context.addInitScript(() => {
  new MutationObserver((_, observer) => {
    const root = document.getElementById("root");
    if (root && root.childElementCount > 0) {
      window.__lumeFirstRenderTextSize = document.documentElement.getAttribute("data-ui-text-size");
      observer.disconnect();
    }
  }).observe(document, { childList: true, subtree: true });
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
await page.goto(baseUrl + "/?bigtree=1&lang=en&theme=ink", { waitUntil: "networkidle" });
await page.waitForSelector(".explorer-tree [data-rel]");
await quiet(page);

const metrics = () =>
  page.evaluate(() => {
    const css = getComputedStyle(document.documentElement);
    const height = (selector) => document.querySelector(selector)?.getBoundingClientRect().height ?? null;
    return {
      attr: document.documentElement.getAttribute("data-ui-text-size"),
      fs13: css.getPropertyValue("--fs-13").trim(),
      fs11: css.getPropertyValue("--fs-11").trim(),
      treeRowH: css.getPropertyValue("--tree-row-h").trim(),
      row: height(".explorer-tree [data-rel]"),
      statusbar: height(".statusbar"),
      tab: height(".tabbar__tab"),
      cached: localStorage.getItem("lume.uiTextSize"),
    };
  });

const scroller = ".explorer-tree";
const topRow = () =>
  page.evaluate((selector) => {
    const tree = document.querySelector(selector);
    const top = tree.getBoundingClientRect().top;
    const rows = Array.from(tree.querySelectorAll("[data-rel]")).filter((row) => !row.classList.contains("is-leaving"));
    let best = null;
    for (const row of rows) {
      const box = row.getBoundingClientRect();
      if (box.bottom > top + 1 && (!best || box.top < best.top)) best = { rel: row.getAttribute("data-rel"), top: box.top - top };
    }
    return best;
  }, scroller);

async function choose(size) {
  await page.keyboard.press("ControlOrMeta+Comma");
  const control = page.locator("[data-ui-text-size-control]");
  await control.waitFor();
  await control.getByRole("tab", { name: size }).click();
  await page.keyboard.press("Escape");
  await page.locator("[data-ui-text-size-control]").waitFor({ state: "detached" });
}

async function expectSize(expected) {
  return until(async () => {
    const value = await metrics();
    for (const [key, want] of Object.entries(expected)) {
      assert(value[key] === want, key + " expected " + JSON.stringify(want) + ", got " + JSON.stringify(value));
    }
    return value;
  });
}

await step("Standard is the default and sets no attribute", async () => {
  await expectSize({ attr: null, fs13: "13px", fs11: "11px", treeRowH: "30px", row: 30, statusbar: 26, tab: 28, cached: null });
});

await step("Large rescales tokens and fixed rows; the tree keeps its scroll anchor", async () => {
  await page.locator(scroller).evaluate((tree) => (tree.scrollTop = 30 * 120));
  await until(async () => assert((await topRow())?.top <= 0, "tree did not scroll"));
  const before = await topRow();
  await choose("Large");
  await expectSize({ attr: "large", fs13: "14px", fs11: "12px", treeRowH: "32px", row: 32, statusbar: 28, tab: 30, cached: "large" });
  const after = await until(async () => {
    const value = await topRow();
    assert(value?.rel === before.rel, "top row moved: " + JSON.stringify(before) + " -> " + JSON.stringify(value));
    return value;
  });
  assert(Math.abs(after.top / 32 - before.top / 30) < 0.1, "anchor offset drifted: " + before.top + " -> " + after.top);
});

await step("Small rescales down and single-line rows do not clip", async () => {
  await choose("Small");
  await expectSize({ attr: "small", fs13: "12px", fs11: "10px", treeRowH: "28px", row: 28, statusbar: 24, tab: 26, cached: "small" });
  const clipped = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".explorer-tree [data-rel], .tabbar__tab, .statusbar"))
      .filter((el) => el.scrollHeight > el.clientHeight + 1)
      .map((el) => el.className),
  );
  assert(clipped.length === 0, "clipped rows: " + clipped.slice(0, 5).join(" | "));
});

await step("the size persists and applies before the first render", async () => {
  await page.waitForTimeout(900);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".explorer-tree [data-rel]");
  await expectSize({ attr: "small", row: 28 });
  const first = await page.evaluate(() => window.__lumeFirstRenderTextSize);
  assert(first === "small", "first render saw " + JSON.stringify(first));
});

await step("back to Standard removes the attribute and the cache", async () => {
  await choose("Standard");
  await expectSize({ attr: null, fs13: "13px", treeRowH: "30px", row: 30, statusbar: 26, tab: 28, cached: null });
});

await context.close();
await browser.close();

const failed = results.filter((result) => !result.ok);
if (errors.length) console.log("page errors:\n  " + errors.slice(0, 8).join("\n  "));
console.log(results.length - failed.length + "/" + results.length + " passed");
process.exit(failed.length || errors.length ? 1 : 0);
