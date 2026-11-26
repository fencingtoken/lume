// Code viewer top gap: line 1 keeps the plain 6px top padding unless the
// floating toolbar would actually cover the first rows; then (and only then)
// .code-root gets data-toolbar-clear and line 1 moves below the toolbar.
//
// Covers: short vs long first line (wrap off and on), a long second line,
// hover not moving the text, the notice banner case, the JSON tree header and
// Markdown plain editing. Screenshots: linen / ink at 980 and 1440 wide.
//
// Run against the shared dev server: node tests/e2e/e2e-code-top-gap.mjs
import { mkdirSync } from "node:fs";
import { appStore, baseUrl as base, frames, getBrowser, quiet, shot, until, gotoApp } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const CODE_FILE = ATLAS + "/src/main.rs";
const SHOTS = "/tmp/code-top-gap";
mkdirSync(SHOTS, { recursive: true });

const LONG = "// " + "a long first line that runs under the floating toolbar ".repeat(5).trim();
const BODY = ["fn main() {", '    println!("hello");', "}", ""].join("\n");
const SHORT_DOC = "// short\n" + BODY;
const LONG_DOC = LONG + "\n" + BODY;
const LONG_SECOND_DOC = "// short\n" + LONG + "\n" + BODY;

const results = [];
const errors = [];
const browser = await getBrowser();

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

// A fresh context whose mock disk holds `content` for main.rs.
async function open({ width = 1440, theme = "ink", content = SHORT_DOC, scene = "code" } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
  await context.addInitScript(
    ([path, text]) => {
      if (text === null) return;
      const mtime = Date.now() - 60_000;
      sessionStorage.setItem("lume.mock.edits.v1", JSON.stringify({ [path]: { content: text, mtime } }));
    },
    [CODE_FILE, scene === "code" ? content : null],
  );
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push("pageerror: " + error));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text());
  });
  await gotoApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=zh");
  await quiet(page);
  if (scene === "code") await waitText(page, content.split("\n")[0].slice(0, 20));
  return page;
}

async function waitText(page, start) {
  await page.locator(".code-root .cm-content").first().waitFor({ timeout: 15000 });
  await until(async () => {
    const first = await page.locator(".code-root .cm-line").first().innerText();
    if (!first.startsWith(start)) throw new Error("line 1=" + first.slice(0, 40));
  }, { timeout: 8000 });
  await frames(page, 3);
}

// Top padding of the code editor and the clearance flag, once settled.
async function state(page) {
  await frames(page, 2);
  return page.evaluate(() => {
    const root = document.querySelector(".code-root");
    const content = root.querySelector(".cm-content");
    return {
      pad: getComputedStyle(content).paddingTop,
      clear: root.dataset.toolbarClear,
      line1Top: Math.round(root.querySelector(".cm-line").getBoundingClientRect().top),
    };
  });
}

async function expectPad(page, pad, label) {
  await until(async () => {
    const now = await state(page);
    if (now.pad !== pad) throw new Error(label + ": padding-top=" + now.pad + " clear=" + now.clear);
  }, { timeout: 4000 });
}

// Hovers the editor (toolbar fades in) and checks the toolbar box against the
// text of the given lines. Returns the overlap list (empty when clear).
async function hoverOverlaps(page, lines = 2) {
  const before = await state(page);
  await page.mouse.move(200, 400);
  await page.locator(".code-root").hover({ position: { x: 120, y: 300 } });
  await until(async () => {
    const opacity = await page.locator(".code-toolbar").evaluate((el) => getComputedStyle(el).opacity);
    if (opacity !== "1") throw new Error("toolbar opacity=" + opacity);
  });
  const after = await state(page);
  if (after.pad !== before.pad || after.line1Top !== before.line1Top) {
    throw new Error("hover moved the text: " + JSON.stringify({ before, after }));
  }
  return page.evaluate((count) => {
    const box = document.querySelector(".code-toolbar").getBoundingClientRect();
    const out = [];
    const rows = [...document.querySelectorAll(".code-root .cm-line")].slice(0, count);
    rows.forEach((line, index) => {
      const range = document.createRange();
      range.selectNodeContents(line);
      for (const rect of range.getClientRects()) {
        if (rect.width === 0) continue;
        const hit = rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
        if (hit) out.push({ line: index + 1, rect: [rect.left, rect.top, rect.right, rect.bottom].map(Math.round) });
      }
    });
    return out;
  }, lines);
}
/* ------------------------------------------------------------------ */
/* 1. Code viewer                                                     */
/* ------------------------------------------------------------------ */
await step("short line 1: padding-top stays 6px and the toolbar covers nothing", async () => {
  const page = await open({ content: SHORT_DOC });
  await expectPad(page, "6px", "short line 1");
  await shot(page, { path: SHOTS + "/code-top-gap-short-ink-1440.png" });
  const hits = await hoverOverlaps(page);
  if (hits.length) throw new Error("toolbar overlaps: " + JSON.stringify(hits));
  await page.context().close();
});

await step("long line 1, wrap off: 50px and hover leaves line 1 uncovered", async () => {
  const page = await open({ content: LONG_DOC });
  await appStore(page, "s.updateSettings({ wordWrap: false })");
  await expectPad(page, "50px", "long line 1, no wrap");
  const hits = await hoverOverlaps(page);
  if (hits.length) throw new Error("toolbar overlaps: " + JSON.stringify(hits));
  await shot(page, { path: SHOTS + "/code-top-gap-long-ink-1440.png" });
  await page.context().close();
});

await step("long line 1, wrap on: 50px and hover leaves line 1 uncovered", async () => {
  const page = await open({ content: LONG_DOC });
  await appStore(page, "s.updateSettings({ wordWrap: true })");
  await until(async () => {
    if (!(await page.locator(".code-root .cm-content.cm-lineWrapping").count())) throw new Error("wrap not applied");
  });
  await expectPad(page, "50px", "long line 1, wrap");
  const hits = await hoverOverlaps(page);
  if (hits.length) throw new Error("toolbar overlaps: " + JSON.stringify(hits));
  await appStore(page, "s.updateSettings({ wordWrap: false })");
  await page.context().close();
});

await step("long line 2 under a short line 1 also gets the strip", async () => {
  const page = await open({ content: LONG_SECOND_DOC });
  await expectPad(page, "50px", "long line 2");
  const hits = await hoverOverlaps(page);
  if (hits.length) throw new Error("toolbar overlaps: " + JSON.stringify(hits));
  await page.context().close();
});

await step("a larger code font is re-measured without a reload", async () => {
  const page = await open({ content: "// " + "x".repeat(47) + "\n" + BODY, width: 1440 });
  await appStore(page, "s.updateSettings({ codeFontSize: 13 })");
  await expectPad(page, "6px", "font 13px");
  await appStore(page, "s.updateSettings({ codeFontSize: 20 })");
  await expectPad(page, "50px", "font 20px");
  await appStore(page, "s.updateSettings({ codeFontSize: 13 })");
  await expectPad(page, "6px", "back to 13px");
  await page.context().close();
});

await step("notice banner: 6px even with a long line 1", async () => {
  const page = await open({ content: LONG_DOC });
  await expectPad(page, "50px", "before the conflict");
  await page.evaluate((path) => window.__lumeMockTouch?.(path), CODE_FILE);
  await page.locator(".code-root .cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("// conflict");
  await page.keyboard.press("Meta+s");
  await page.locator(".code-banner.is-conflict").waitFor({ timeout: 6000 });
  await expectPad(page, "6px", "with a notice");
  await shot(page, { path: SHOTS + "/code-top-gap-notice-ink-1440.png" });
  await page.context().close();
});

/* ------------------------------------------------------------------ */
/* 2. Other themes and widths (ink at 1440 is section 1)              */
/* ------------------------------------------------------------------ */
for (const theme of ["linen", "ink"]) {
  for (const width of [980, 1440]) {
    if (theme === "ink" && width === 1440) continue;
    await step("toolbar clearance in " + theme + " at " + width + ": 6px short, 50px long, nothing covered", async () => {
      const page = await open({ theme, width, content: SHORT_DOC });
      await expectPad(page, "6px", "short line 1 at " + width);
      await shot(page, { path: SHOTS + "/code-top-gap-short-" + theme + "-" + width + ".png" });
      await page.context().close();
      const long = await open({ theme, width, content: LONG_DOC });
      await expectPad(long, "50px", "long line 1 at " + width);
      const hits = await hoverOverlaps(long);
      if (hits.length) throw new Error("toolbar overlaps: " + JSON.stringify(hits));
      await shot(long, { path: SHOTS + "/code-top-gap-long-" + theme + "-" + width + ".png" });
      await long.context().close();
    });
  }
}

/* ------------------------------------------------------------------ */
/* 3. JSON tree header                                                 */
/* ------------------------------------------------------------------ */
for (const width of [980, 1440]) {
  await step("JSON tree header is not covered by the toolbar at " + width, async () => {
    const page = await open({ width, content: SHORT_DOC });
    await page.keyboard.press("Meta+p");
    await page.locator(".quickopen-input").fill("app.json");
    await page.locator(".quickopen-item", { hasText: "app.json" }).first().click();
    await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "app.json" }).waitFor();
    await page.locator('button[aria-label="树视图"]').click();
    await page.locator(".code-json-tree__head").waitFor();
    await frames(page, 4);
    const result = await until(async () => {
      const value = await page.evaluate(() => {
        const box = document.querySelector(".code-toolbar").getBoundingClientRect();
        const head = document.querySelector(".code-json-tree__head");
        const hits = [...head.children].filter((child) => {
          const rect = child.getBoundingClientRect();
          return rect.width > 0 && rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top;
        });
        return { pad: getComputedStyle(head).paddingTop, hits: hits.map((child) => child.className) };
      });
      if (value.hits.length) throw new Error("toolbar covers " + value.hits.join(", ") + " (pad " + value.pad + ")");
      return value;
    });
    console.log("  json tree head padding-top at " + width + ": " + result.pad);
    await shot(page, { path: SHOTS + "/code-top-gap-json-tree-ink-" + width + ".png" });
    await page.context().close();
  });
}

/* ------------------------------------------------------------------ */
/* 4. Markdown plain editing: no fixed strip                           */
/* ------------------------------------------------------------------ */
await step("Markdown plain edit keeps the 6px top padding", async () => {
  const page = await open({ scene: "docs" });
  await appStore(page, "s.updateSettings({ markdownEditStyle: 'plain' })");
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor .cm-content").waitFor();
  await frames(page, 4);
  const value = await page.evaluate(() => {
    const content = document.querySelector(".md-source-editor .cm-content");
    const host = document.querySelector(".md-source-editor").getBoundingClientRect();
    const line = document.querySelector(".md-source-editor .cm-line").getBoundingClientRect();
    return { pad: getComputedStyle(content).paddingTop, gap: Math.round(line.top - host.top), live: content.closest(".cm-md-live") !== null };
  });
  if (value.live) throw new Error("editor is still in live style");
  if (value.pad !== "6px" || value.gap > 8) throw new Error("markdown top: " + JSON.stringify(value));
  await shot(page, { path: SHOTS + "/code-top-gap-md-plain-ink-1440.png" });
  await appStore(page, "s.updateSettings({ markdownEditStyle: 'live' })");
  await page.context().close();
});

await browser.close();
const failed = results.filter((result) => !result.ok);
if (errors.length) console.log("page errors:\n  " + errors.slice(0, 10).join("\n  "));
console.log(results.length - failed.length + "/" + results.length + " passed");
if (failed.length || errors.length) process.exit(1);
