// Markdown insert toolbar (md-toolbar): formatting buttons, heading menu,
// table grid + table actions, code language picker, math/mermaid/hr,
// keyboard roving, tooltips with shortcuts, Enter list continuation and the
// collapse into an Insert menu in narrow panes. Screenshots go to
// /tmp/md-toolbar/ in linen and ink.
//
// Run: LUME_URL=http://127.0.0.1:5171 node tests/e2e/e2e-md-toolbar.mjs
import fs from "node:fs";
import { baseUrl as base, frames, getBrowser, shot, until } from "./harness.mjs";

const OUT = process.env.LUME_SHOTS_DIR ?? "/tmp/md-toolbar";
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(10000);
page.on("pageerror", (error) => errors.push("pageerror: " + error));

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

const EDITOR = ".md-source-editor .cm-editor";
const VIEW_OF = `async () => {
  const url = performance.getEntriesByType("resource").map((e) => e.name).find((n) => n.includes("/.vite/deps/@codemirror_view.js"));
  const { EditorView } = await import(url);
  const dom = document.querySelector(${JSON.stringify(EDITOR)});
  return dom ? EditorView.findFromDOM(dom) : null;
}`;
const doc = () => page.evaluate(`(${VIEW_OF})().then((v) => v?.state.doc.toString() ?? "")`);
/** Replace the document; "‸" marks the cursor, «» a selection. */
async function setDoc(spec) {
  await page.evaluate(
    `(${VIEW_OF})().then((v) => {
      let text = ${JSON.stringify(spec)};
      let a = text.indexOf("«"), b;
      if (a >= 0) { text = text.replace("«", ""); b = text.indexOf("»"); text = text.replace("»", ""); }
      else { a = b = text.indexOf("‸"); if (a < 0) a = b = text.length; text = text.replace("‸", ""); }
      v.focus();
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: a, head: b } });
      v.focus();
    })`,
  );
  await frames(page);
}
const btn = (id) => page.locator('.md-tb [data-md-action="' + id + '"]');
async function expectDoc(check, label) {
  await until(async () => {
    const text = await doc();
    if (!check(text)) throw new Error(label + " — doc: " + JSON.stringify(text.slice(0, 200)));
  });
}

async function openEdit(theme) {
  await page.goto(base + "/?scene=docs&theme=" + theme + "&lang=en", { waitUntil: "networkidle" });
  // The mode is remembered per file, so the page may already open in Edit.
  await page.locator(".md-content h1, " + EDITOR).first().waitFor({ timeout: 15000 });
  if ((await page.locator(EDITOR).count()) === 0) {
    await page.locator(".md-toolbar .lm-segmented__item", { hasText: /^Edit$/ }).first().click();
  }
  await page.locator(EDITOR).waitFor();
  await page.locator(".md-tb").waitFor();
}

await openEdit("linen");

await step("bold wraps the selection, shows pressed and unwraps", async () => {
  await setDoc("say «hello» now");
  await btn("bold").click();
  await expectDoc((t) => t === "say **hello** now", "bold");
  await until(async () => {
    if ((await btn("bold").getAttribute("aria-pressed")) !== "true") throw new Error("bold not pressed");
  });
  await btn("bold").click();
  await expectDoc((t) => t === "say hello now", "unbold");
});

await step("Cmd+B / Cmd+I / Cmd+E / Cmd+K insert selected placeholders", async () => {
  await setDoc("‸");
  await page.keyboard.press("Meta+b");
  await expectDoc((t) => t === "**bold text**", "mod-b");
  await page.keyboard.type("x");
  await expectDoc((t) => t === "**x**", "placeholder was selected");
  await setDoc("a ‸");
  await page.keyboard.press("Meta+k");
  await expectDoc((t) => t === "a [link text](https://)", "mod-k");
  await setDoc("«v»");
  await page.keyboard.press("Meta+e");
  await expectDoc((t) => t === "`v`", "mod-e");
});

await step("heading menu sets and clears a level", async () => {
  await setDoc("Title‸");
  await btn("heading").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Heading 2" }).click();
  await expectDoc((t) => t === "## Title", "h2");
  await btn("heading").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Paragraph" }).click();
  await expectDoc((t) => t === "Title", "paragraph");
});

await step("list, task and quote buttons work over several lines", async () => {
  await setDoc("«a\nb»");
  await btn("orderedList").click();
  await expectDoc((t) => t === "1. a\n2. b", "ordered");
  await btn("taskList").click();
  await expectDoc((t) => t === "- [ ] a\n- [ ] b", "task");
  await btn("quote").click();
  await expectDoc((t) => t === "> - [ ] a\n> - [ ] b", "quote");
});

await step("Enter continues a list and exits on an empty item", async () => {
  await setDoc("- one‸");
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t === "- one\n- two\n", "continue/exit");
});
await step("code block picker filters languages and puts the cursor inside", async () => {
  await setDoc("‸");
  await btn("codeBlock").click();
  const input = page.locator(".md-tb-lang input");
  await input.waitFor();
  await shot(page, { path: OUT + "/lang-linen.png" });
  await input.fill("py");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t === "```python\n\n```\n", "python block");
  await page.keyboard.type("x = 1");
  await expectDoc((t) => t.includes("python\nx = 1\n"), "cursor inside");
  await btn("codeBlock").click();
  await page.locator(".md-tb-lang input").fill("rust");
  await page.keyboard.press("Enter");
  await expectDoc((t) => t.startsWith("```rust\nx = 1"), "language changed in place");
});

await step("table grid is keyboard navigable and table actions edit the table", async () => {
  await setDoc("‸");
  await btn("table").click();
  const grid = page.locator('[data-testid="md-table-grid"]');
  await grid.waitFor();
  await until(async () => {
    if (!(await grid.evaluate((el) => el === document.activeElement))) throw new Error("grid not focused");
  });
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowDown");
  if ((await grid.getAttribute("aria-valuetext")) !== "4 × 4 table") throw new Error("size " + (await grid.getAttribute("aria-valuetext")));
  await shot(page, { path: OUT + "/grid-linen.png" });
  await page.keyboard.press("Enter");
  await expectDoc((t) => t.split("\n").filter((l) => l.startsWith("|")).length === 5 && t.includes("Column 4"), "4x4 table");
  await page.keyboard.type("Name");
  await btn("table").click();
  await page.locator(".lm-menu").waitFor();
  await shot(page, { path: OUT + "/table-menu-linen.png" });
  // Fresh menu: no row highlighted, disabled ones included (cursor is in the header).
  const activeOnOpen = await page.locator(".lm-menu .lm-menu__item.is-active").count();
  if (activeOnOpen !== 0) throw new Error(activeOnOpen + " rows active on open");
  // Arrow keys skip disabled rows: header row disables "Add row above", move row up/down, move column left.
  const activeLabel = () => page.locator(".lm-menu .lm-menu__item.is-active").innerText();
  await page.keyboard.press("ArrowDown");
  if ((await activeLabel()) !== "Add row below") throw new Error("first active: " + (await activeLabel()));
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  if ((await activeLabel()) !== "Move column right") throw new Error("skip disabled: " + (await activeLabel()));
  await page.keyboard.press("Escape");
  await btn("table").click();
  await page.locator(".lm-menu").waitFor();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Add column right" }).click();
  await expectDoc((t) => /^\| Name +\| +\| Column 2/.test(t), "column added right of Name");
  await btn("table").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Align center" }).click();
  // The cursor follows the new column, so that column gets centred.
  await expectDoc((t) => /^\| Name +\| +\|[^\n]*\n\| -+ \| :-+: \|/.test(t), "new column centred");
});

await step("hr, mermaid and math insert templates", async () => {
  await setDoc("text‸");
  await btn("hr").click();
  await expectDoc((t) => t === "text\n\n---\n", "hr padded");
  await setDoc("‸");
  await btn("mermaid").click();
  await expectDoc((t) => t.startsWith("```mermaid\nflowchart TD"), "mermaid");
  await setDoc("‸");
  await btn("math").click();
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Inline math" }).click();
  await expectDoc((t) => t === "$E = mc^2$", "inline math");
});

await step("arrow keys move between toolbar buttons; tooltips show shortcuts", async () => {
  await btn("bold").focus();
  await page.keyboard.press("ArrowRight");
  const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-md-action"));
  if (focused !== "italic") throw new Error("focus went to " + focused);
  await btn("bold").hover();
  const tip = await page.locator(".lm-portal-tip").last().innerText();
  if (!/^Bold \((⌘|Ctrl\+)B\)$/.test(tip)) throw new Error("tip " + tip);
});

await shot(page.locator(".md-tb"), { path: OUT + "/toolbar-linen.png" });

await step("narrow panes collapse rare items into an Insert menu", async () => {
  await page.setViewportSize({ width: 760, height: 900 });
  await until(async () => {
    if ((await btn("insert").count()) !== 1) throw new Error("no Insert button");
  });
  if ((await btn("hr").count()) !== 0) throw new Error("hr still inline");
  await setDoc("x‸");
  await btn("insert").click();
  await page.locator(".lm-menu").waitFor();
  await shot(page, { path: OUT + "/insert-menu-linen.png" });
  await page.locator(".lm-menu .lm-menu__item", { hasText: "Divider" }).click();
  await expectDoc((t) => t === "x\n\n---\n", "hr via Insert");
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("ink theme screenshots", async () => {
  await openEdit("ink");
  await setDoc("| A | B |\n| - | - |\n| ‸ |   |\n");
  await shot(page.locator(".md-tb"), { path: OUT + "/toolbar-ink.png" });
  await btn("table").click();
  await page.locator(".lm-menu").waitFor();
  await shot(page, { path: OUT + "/table-menu-ink.png" });
  await page.keyboard.press("Escape");
  await setDoc("‸");
  await btn("table").click();
  await page.locator('[data-testid="md-table-grid"]').waitFor();
  await shot(page, { path: OUT + "/grid-ink.png" });
  await page.keyboard.press("Escape");
  await btn("codeBlock").click();
  await page.locator(".md-tb-lang input").waitFor();
  await shot(page, { path: OUT + "/lang-ink.png" });
  await page.keyboard.press("Escape");
});

await browser.close();
const failed = results.filter((r) => !r.ok);
if (errors.length) console.log("page errors:\n  " + errors.join("\n  "));
console.log(results.length - failed.length + "/" + results.length + " passed");
process.exit(failed.length || errors.length ? 1 : 0);
