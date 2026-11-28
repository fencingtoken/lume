// Code viewer top gap: line 1 always keeps the plain 6px top padding. The
// floating toolbar reserves no strip above it; it shows only while the pointer
// is near it (hooks/useToolbarReveal.ts), so reading anywhere else never has
// text under it.
//
// Covers: short vs long first line (wrap off and on), a long second line, an
// editable file (the toolbar is not pinned), reveal not moving the text, the
// notice banner case, the JSON tree header and Markdown plain editing.
// Screenshots: linen / ink at 980 and 1440 wide.
//
// Run against the shared dev server: node tests/e2e/e2e-code-top-gap.mjs
import { mkdirSync } from "node:fs";
import { appStore, baseUrl as base, frames, getBrowser, quiet, revealCodeToolbar, shot, until, gotoApp } from "./harness.mjs";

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

// Top padding of the code editor and where line 1 sits, once settled.
async function state(page) {
  await frames(page, 2);
  return page.evaluate(() => {
    const root = document.querySelector(".code-root");
    const content = root.querySelector(".cm-content");
    return {
      pad: getComputedStyle(content).paddingTop,
      line1Top: Math.round(root.querySelector(".cm-line").getBoundingClientRect().top),
    };
  });
}

async function expectPad(page, pad, label) {
  await until(async () => {
    const now = await state(page);
    if (now.pad !== pad) throw new Error(label + ": padding-top=" + now.pad);
  }, { timeout: 4000 });
}

const toolbarStyle = (page) =>
  page.locator(".code-toolbar").evaluate((el) => ({ opacity: getComputedStyle(el).opacity, events: getComputedStyle(el).pointerEvents }));

// The pointer rests in the text, as while reading: the toolbar stays hidden and
// lets clicks through to the text under it.
async function expectHiddenWhileReading(page, label) {
  await page.mouse.move(200, 400);
  await page.mouse.move(240, 420);
  await until(async () => {
    const style = await toolbarStyle(page);
    if (style.opacity !== "0" || style.events !== "none") throw new Error(label + ": toolbar shown while reading " + JSON.stringify(style));
  });
}

// Reveals the toolbar by moving onto it; the text must not move. Returns the
// rows of the first lines it covers while shown (reaching for it may cover
// them; that is the point of not reserving a strip).
async function revealOverlaps(page, lines = 2) {
  const before = await state(page);
  await revealCodeToolbar(page);
  const after = await state(page);
  if (after.pad !== before.pad || after.line1Top !== before.line1Top) {
    throw new Error("revealing the toolbar moved the text: " + JSON.stringify({ before, after }));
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
await step("short line 1: 6px, hidden while reading, covers nothing when revealed", async () => {
  const page = await open({ content: SHORT_DOC });
  await expectPad(page, "6px", "short line 1");
  await expectHiddenWhileReading(page, "short line 1");
  await shot(page, { path: SHOTS + "/code-top-gap-short-ink-1440.png" });
  const hits = await revealOverlaps(page);
  if (hits.length) throw new Error("toolbar overlaps a short line: " + JSON.stringify(hits));
  await page.context().close();
});

for (const wrap of [false, true]) {
  await step("long line 1, wrap " + (wrap ? "on" : "off") + ": no strip, hidden while reading", async () => {
    const page = await open({ content: LONG_DOC });
    await appStore(page, "s.updateSettings({ wordWrap: a })", wrap);
    await until(async () => {
      const wrapped = (await page.locator(".code-root .cm-content.cm-lineWrapping").count()) > 0;
      if (wrapped !== wrap) throw new Error("wrap not applied");
    });
    await expectPad(page, "6px", "long line 1");
    const line1 = await state(page);
    await expectHiddenWhileReading(page, "long line 1");
    await shot(page, { path: SHOTS + "/code-top-gap-long-" + (wrap ? "wrap" : "nowrap") + "-ink-1440.png" });
    // Reaching for the toolbar shows it over the end of line 1 without moving it.
    const hits = await revealOverlaps(page);
    if (!hits.length) throw new Error("expected the revealed toolbar over the long line 1");
    if ((await state(page)).line1Top !== line1.line1Top) throw new Error("line 1 moved");
    await expectHiddenWhileReading(page, "after the reveal");
    await appStore(page, "s.updateSettings({ wordWrap: false })");
    await page.context().close();
  });
}

await step("a resting hint marks the corner; keyboard focus shows the toolbar", async () => {
  const page = await open({ content: LONG_DOC });
  await expectHiddenWhileReading(page, "hint");
  const hint = () =>
    page.locator(".code-toolbar-hint").evaluate((el) => ({ opacity: Number(getComputedStyle(el).opacity), events: getComputedStyle(el).pointerEvents }));
  await until(async () => {
    const value = await hint();
    if (!(value.opacity > 0.3) || value.events !== "none") throw new Error("hint at rest " + JSON.stringify(value));
  });
  // Covers at most one button's width of the corner, nothing like the toolbar.
  const widths = await page.evaluate(() => ({
    hint: document.querySelector(".code-toolbar-hint").getBoundingClientRect().width,
    toolbar: document.querySelector(".code-toolbar").getBoundingClientRect().width,
  }));
  if (widths.hint > 28 || widths.hint * 4 > widths.toolbar) throw new Error("hint too wide " + JSON.stringify(widths));
  await revealCodeToolbar(page);
  await until(async () => {
    if ((await hint()).opacity !== 0) throw new Error("hint stays under the revealed toolbar");
  });
  await page.mouse.move(240, 420);
  // Tab reaches the real buttons (they are tab stops); focus alone reveals them.
  // Save is disabled on a clean file, so take the first enabled button.
  const button = page.locator(".code-toolbar button:not([disabled])").first();
  const tabbable = await button.evaluate((el) => el.tabIndex >= 0);
  if (!tabbable) throw new Error("toolbar buttons are not tab stops");
  await button.focus();
  await until(async () => {
    const style = await toolbarStyle(page);
    if (style.opacity !== "1") throw new Error("focused toolbar stays hidden " + JSON.stringify(style));
    if ((await hint()).opacity !== 0) throw new Error("hint shown over the focused toolbar");
  });
  await page.context().close();
});

await step("long line 2 under a short line 1: no strip either", async () => {
  const page = await open({ content: LONG_SECOND_DOC });
  await expectPad(page, "6px", "long line 2");
  await expectHiddenWhileReading(page, "long line 2");
  await page.context().close();
});

await step("an editable file with the caret in line 1 does not pin the toolbar", async () => {
  const page = await open({ content: LONG_DOC });
  await page.locator(".code-root .cm-line").first().click({ position: { x: 40, y: 8 } });
  await page.keyboard.press("End");
  await page.keyboard.insertText(" edited");
  await expectPad(page, "6px", "after an edit");
  await expectHiddenWhileReading(page, "dirty file");
  // ⌘S still saves without the toolbar; its feedback pill shows it briefly.
  await page.keyboard.press("Meta+s");
  await until(async () => {
    const dirty = await appStore(page, "return Boolean(s.tabs.find((t) => t.id === s.activeTabId)?.dirty)");
    if (dirty) throw new Error("still dirty");
  }, { timeout: 6000 });
  await expectPad(page, "6px", "after save");
  await page.context().close();
});

await step("notice banner: 6px and the toolbar is out of the way", async () => {
  const page = await open({ content: LONG_DOC });
  await expectPad(page, "6px", "before the conflict");
  await page.evaluate((path) => window.__lumeMockTouch?.(path), CODE_FILE);
  await page.locator(".code-root .cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("// conflict");
  await page.keyboard.press("Meta+s");
  await page.locator(".code-banner.is-conflict").waitFor({ timeout: 6000 });
  await expectPad(page, "6px", "with a notice");
  const display = await page.locator(".code-toolbar").evaluate((el) => getComputedStyle(el).display);
  if (display !== "none") throw new Error("toolbar shown over the banner: display=" + display);
  await shot(page, { path: SHOTS + "/code-top-gap-notice-ink-1440.png" });
  await page.context().close();
});

/* ------------------------------------------------------------------ */
/* 2. Other themes and widths (ink at 1440 is section 1)              */
/* ------------------------------------------------------------------ */
for (const theme of ["linen", "ink"]) {
  for (const width of [980, 1440]) {
    if (theme === "ink" && width === 1440) continue;
    await step("top gap in " + theme + " at " + width + ": 6px short and long, hidden while reading", async () => {
      for (const content of [SHORT_DOC, LONG_DOC]) {
        const page = await open({ theme, width, content });
        await expectPad(page, "6px", (content === LONG_DOC ? "long" : "short") + " line 1 at " + width);
        await expectHiddenWhileReading(page, theme + " " + width);
        await shot(page, { path: SHOTS + "/code-top-gap-" + (content === LONG_DOC ? "long" : "short") + "-" + theme + "-" + width + ".png" });
        await page.context().close();
      }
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
    await revealCodeToolbar(page);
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
