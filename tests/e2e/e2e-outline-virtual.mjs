// Outline panel virtualization (outline-perf): long outlines render only a
// window of rows, the active heading is followed by setting scrollTop (no
// scrollIntoView), Tab still walks the rows, and rows keep a uniform pitch
// from --outline-row-h at every interface text size.
//
// Run with the shared dev server: node tests/e2e/e2e-outline-virtual.mjs
import { appStore, baseUrl, frames, getBrowser, isWebKit, openApp, until } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});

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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const HEADINGS = 300;
let md = "# Long outline\n\n";
for (let i = 1; i < HEADINGS; i++) md += (i % 4 === 0 ? "### " : "## ") + "Section " + i + "\n\nText for section " + i + ".\n\n";
const SYMBOLS = 1500;
let ts = "";
for (let i = 0; i < SYMBOLS; i++) ts += "export function fn" + i + "(value: number): number {\n  return value + " + i + ";\n}\n";

await openApp(page, baseUrl + "/?scene=docs&theme=ink&lang=en");
await page.locator(".explorer-tree [data-rel]").first().waitFor();
await page.evaluate(
  async (files) => {
    const url =
      performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name).pathname + new URL(entry.name).search)
        .find((name) => name.startsWith("/src/mock/index.ts")) ?? "/src/mock/index.ts";
    const { mockInvoke } = await import(url);
    for (const [path, content] of files) {
      await mockInvoke("fs_create", { path, kind: "file" });
      await mockInvoke("fs_write", { path, content });
    }
  },
  [
    [ATLAS + "/docs/long-outline.md", md],
    [ATLAS + "/src/long-symbols.ts", ts],
  ],
);

const nav = page.locator(".outline__nav");
const rows = page.locator(".outline__item");
const outlineState = () =>
  page.evaluate(() => {
    const scroller = document.querySelector(".outline__nav");
    const items = [...document.querySelectorAll(".outline__item")];
    const box = scroller?.getBoundingClientRect();
    const active = document.querySelector(".outline__item.is-active");
    const activeBox = active?.getBoundingClientRect();
    return {
      count: Number(document.querySelector(".outline__count")?.textContent ?? 0),
      rendered: items.length,
      indices: items.map((item) => Number(item.dataset.index)),
      tops: items.slice(0, 6).map((item) => item.getBoundingClientRect().top),
      heights: [...new Set(items.map((item) => Math.round(item.getBoundingClientRect().height)))],
      pitch: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--outline-row-h")),
      activeId: active?.getAttribute("data-outline-id") ?? null,
      activeVisible: !!(box && activeBox && activeBox.top >= box.top - 1 && activeBox.bottom <= box.bottom + 1),
      scrollTop: scroller?.scrollTop ?? 0,
      scrollHeight: scroller?.scrollHeight ?? 0,
      clientHeight: scroller?.clientHeight ?? 0,
    };
  });

await step("long Markdown outline renders a window of rows at a uniform pitch", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/docs/long-outline.md");
  await until(async () => assert((await outlineState()).count === HEADINGS, "outline count"), { timeout: 10000 });
  const state = await outlineState();
  assert(state.rendered < 160, "rendered " + state.rendered + " of " + state.count);
  assert(state.heights.length === 1 && state.heights[0] === state.pitch - 1, "row heights " + state.heights + " pitch " + state.pitch);
  for (let k = 1; k < state.tops.length; k++) assert(Math.abs(state.tops[k] - state.tops[k - 1] - state.pitch) < 0.5, "pitch " + state.tops);
  assert(state.scrollHeight > state.count * state.pitch, "spacer holds every row: " + state.scrollHeight);
});

await step("the active heading is followed when the document scrolls far", async () => {
  await page.locator('[data-viewer-cache-layer][data-visible="true"] .md-scroll').first().evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await until(async () => {
    const state = await outlineState();
    assert(state.activeId && /section-299/.test(state.activeId), "active " + state.activeId);
    assert(state.activeVisible, "active row off screen at scrollTop " + state.scrollTop);
  }, { timeout: 5000 });
  await page.locator('[data-viewer-cache-layer][data-visible="true"] .md-scroll').first().evaluate((scroller) => {
    scroller.scrollTop = 0;
  });
  await until(async () => {
    const state = await outlineState();
    assert(state.activeVisible && state.scrollTop < 3 * state.pitch, "back at top: " + state.scrollTop + " " + state.activeId);
  }, { timeout: 5000 });
});

await step("scrolling the outline fills the window and a far row still jumps", async () => {
  await nav.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await frames(page, 3);
  const state = await outlineState();
  assert(state.indices.includes(HEADINGS - 1), "last row not rendered: " + state.indices.slice(-3));
  assert(state.rendered < 160, "rendered " + state.rendered);
  await rows.filter({ hasText: "Section 290" }).first().click();
  await until(async () => assert(/section-290/.test((await outlineState()).activeId ?? ""), "active after click"), { timeout: 5000 });
  // The jump is a smooth scroll; wait for it to land so the next step's
  // scroll to the top is not swallowed by it.
  const docScroll = page.locator('[data-viewer-cache-layer][data-visible="true"] .md-scroll').first();
  let last = -1;
  await until(async () => {
    const top = await docScroll.evaluate((scroller) => scroller.scrollTop);
    const settled = top > 0 && top === last;
    last = top;
    assert(settled, "document still scrolling: " + top);
  }, { timeout: 5000, interval: 120 });
});

await step("Tab walks the rows in order and the focused row stays rendered", async () => {
  // Let the jump above settle, then bring document and outline to the top.
  await until(async () => {
    await page.locator('[data-viewer-cache-layer][data-visible="true"] .md-scroll').first().evaluate((scroller) => {
      scroller.scrollTop = 0;
    });
    await frames(page, 3);
    const state = await outlineState();
    assert(state.scrollTop < 3 * 32, "outline back at top: " + state.scrollTop + " " + state.activeId);
  }, { timeout: 5000, interval: 200 });
  await page.locator('.outline__item[data-index="0"]').focus();
  // The rows are buttons. WebKit's Tab skips buttons (macOS "Keyboard
  // navigation" off); Option+Tab is how a keyboard user reaches them there.
  const tab = isWebKit ? "Alt+Tab" : "Tab";
  for (let k = 0; k < 40; k++) await page.keyboard.press(tab);
  const focused = await page.evaluate(() => Number(document.activeElement?.dataset?.index ?? -1));
  assert(focused === 40, "focused index " + focused);
  await nav.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await frames(page, 3);
  const still = await page.evaluate(() => Number(document.activeElement?.dataset?.index ?? -1));
  assert(still === 40, "focus lost after scrolling away: " + still);
  await page.keyboard.press(isWebKit ? "Alt+Shift+Tab" : "Shift+Tab");
  assert((await page.evaluate(() => Number(document.activeElement?.dataset?.index ?? -1))) === 39, "Shift+Tab");
});

await step("1500 code symbols render a window and reach the last symbol", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/src/long-symbols.ts");
  await until(async () => assert((await outlineState()).count === SYMBOLS, "symbol count " + (await outlineState()).count), { timeout: 15000 });
  const state = await outlineState();
  assert(state.rendered < 160, "rendered " + state.rendered);
  await nav.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight;
  });
  await frames(page, 3);
  const end = await outlineState();
  assert(end.indices.includes(SYMBOLS - 1), "last symbol missing");
  await rows.filter({ hasText: "fn1499" }).first().click();
  await until(async () => {
    const line = await page.evaluate(() => document.querySelector('[data-viewer-cache-layer][data-visible="true"] .cm-activeLine')?.textContent ?? "");
    assert(line.includes("fn1499"), "editor line " + line);
  }, { timeout: 5000 });
});

await step("row pitch follows the interface text size", async () => {
  await appStore(page, "s.openFile(a)", ATLAS + "/docs/long-outline.md");
  await until(async () => assert((await outlineState()).count === HEADINGS, "outline count"), { timeout: 10000 });
  for (const [size, pitch] of [["large", 34], ["small", 30], ["standard", 32]]) {
    await appStore(page, "s.updateSettings({ uiTextSize: a })", size);
    await until(async () => {
      const state = await outlineState();
      assert(state.pitch === pitch, size + " token " + state.pitch);
      assert(state.heights.length === 1 && state.heights[0] === pitch - 1, size + " heights " + state.heights);
      for (let k = 1; k < state.tops.length; k++) assert(Math.abs(state.tops[k] - state.tops[k - 1] - pitch) < 0.5, size + " tops " + state.tops);
    }, { timeout: 3000 });
  }
});

await step("no page errors", () => {
  assert(errors.length === 0, errors.join(" | "));
});

await browser.close();
const failed = results.filter((result) => !result.ok);
console.log(results.length - failed.length + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
