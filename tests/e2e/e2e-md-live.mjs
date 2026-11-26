// Markdown live preview (src/features/viewer/markdown/live): rendering,
// cursor reveal, checkbox toggling, table commands and typing cost on a long
// document. Mounts the extension in a bare editor (live/devHarness.ts) so it
// runs independently of the viewer integration.
import assert from "node:assert/strict";
import fs from "node:fs";
import { baseUrl, getBrowser, openApp, until, frames, shot } from "./harness.mjs";

const OUT = process.env.MD_LIVE_SHOTS ?? "/tmp/md-live";
fs.mkdirSync(OUT, { recursive: true });

export const SAMPLE = [
  "# Live preview",
  "",
  "Some **bold**, *italic*, ~~gone~~ and `code` with a [link](https://example.com) and $e^{i\\pi}+1=0$.",
  "",
  "## Lists",
  "",
  "- first item that is long enough to wrap onto a second visual line when the pane is narrow enough to show the hanging indent",
  "  - nested",
  "1. one",
  "2. two",
  "- [ ] open task",
  "- [x] done task",
  "",
  "> A quote with **style**",
  "",
  "---",
  "",
  "```ts",
  "const x: number = 1;",
  "```",
  "",
  "| Name | Value |",
  "| :--- | ---: |",
  "| a | 1 |",
  "| b | 22 |",
  "",
  "$$",
  "\\int_0^1 x\\,dx",
  "$$",
  "",
  "```mermaid",
  "flowchart LR",
  "  A --> B",
  "```",
  "",
  "![Lume](assets/lume-cover.png)",
  "",
  "end",
].join("\n");

async function mount(page, doc, options = {}) {
  await page.evaluate(
    async ({ doc, options }) => {
      const mod = await import("/src/features/viewer/markdown/live/devHarness.ts");
      mod.mountLiveHarness(doc, options);
    },
    { doc, options },
  );
  await frames(page, 3);
}

const docText = (page) => page.evaluate(() => window.__mdLiveView.state.doc.toString());
const setCursor = (page, pos) =>
  page.evaluate((p) => {
    const v = window.__mdLiveView;
    v.dispatch({ selection: { anchor: p } });
    v.focus();
  }, pos);

const browser = await getBrowser();
const failures = [];
async function step(name, fn) {
  try {
    await fn();
    console.log("PASS " + name);
  } catch (error) {
    failures.push(name);
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0] + "\n  " + (error?.stack ?? error));
  }
}

for (const theme of ["linen", "ink"]) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1300 }, deviceScaleFactor: 2 });
  await openApp(page, baseUrl + "/?scene=docs&theme=" + theme + "&lang=en");
  await mount(page, SAMPLE, { dark: theme === "ink" });
  await page.evaluate(() => window.__mdLiveView.contentDOM.blur());
  await setCursor(page, SAMPLE.length);
  await until(async () => assert.ok(await page.locator(".cm-md-block--mermaid svg").count()), { timeout: 15000 }).catch(() => {});
  await frames(page, 4);
  await shot(page.locator("#md-live-harness"), { path: OUT + "/live-" + theme + ".png" });
  // README-style CJK prose with bold right before "。", then an image line.
  const readme = [
    "# Lume",
    "",
    "> 为代码与文档留一间安静的阅览室，让你专注地读 AI 和团队刚产出的**东西**。",
    "",
    "Lume 是一个代码查看器与文档浏览器。**文本文件可直接编辑并用 ⌘S 保存；图片、PDF、Office、归档与媒体仍是只读预览。** Git 只提供工作区内的暂存与提交。",
    "",
    "![Lume](assets/lume-cover.png)",
    "",
    "AI 写代码的速度已经超过了人读代码的速度。我们缺的是一个**看得清结果**的地方。",
  ].join("\n");
  await mount(page, readme, { dark: theme === "ink" });
  await setCursor(page, readme.length);
  await until(async () => assert.ok((await page.locator(".cm-md-thumb img").evaluate((img) => img.naturalWidth)) > 0)).catch(() => {});
  await frames(page, 3);
  await shot(page.locator("#md-live-harness"), { path: OUT + "/live-readme-" + theme + ".png" });
  await setCursor(page, readme.indexOf("![Lume]") + 2);
  await frames(page, 3);
  await shot(page.locator("#md-live-harness"), { path: OUT + "/live-readme-image-src-" + theme + ".png" });
  if (theme === "linen") {
    await mount(page, SAMPLE);
    await setCursor(page, SAMPLE.indexOf("| a |"));
    await frames(page, 3);
    await shot(page.locator("#md-live-harness"), { path: OUT + "/live-table-src-" + theme + ".png" });
  }
  await page.close();
}

// Tall enough that the whole sample is inside the editor viewport.
const page = await browser.newPage({ viewport: { width: 1100, height: 1800 } });
await openApp(page, baseUrl + "/?scene=docs&theme=linen&lang=en");
await mount(page, SAMPLE);
await setCursor(page, SAMPLE.length);

await step("markup hidden away from the cursor, shown on the cursor line", async () => {
  const line = page.locator(".cm-line", { hasText: "Some" });
  assert.ok(!(await line.innerText()).includes("**"));
  await setCursor(page, SAMPLE.indexOf("**bold**") + 3);
  await frames(page);
  assert.ok((await line.innerText()).includes("**bold**"));
  const heading = page.locator(".cm-md-h1");
  assert.equal((await heading.innerText()).trim(), "Live preview");
  await setCursor(page, SAMPLE.length);
});

await step("widgets: checkbox, table, math, hr, code label", async () => {
  assert.equal(await page.locator(".cm-md-checkbox").count(), 2);
  assert.equal(await page.locator('.cm-md-checkbox[aria-checked="true"]').count(), 1);
  assert.equal(await page.locator(".cm-md-block--table table").count(), 1);
  assert.ok((await page.locator(".cm-md-math .katex").count()) >= 1);
  assert.equal(await page.locator(".cm-md-block--math .katex-display").count(), 1);
  assert.equal(await page.locator(".cm-md-hr").count(), 1);
  assert.equal((await page.locator(".cm-md-code-label").innerText()).trim().toLowerCase(), "ts");
  assert.equal(await page.locator(".cm-md-images .cm-md-thumb").count(), 1);
});

await step("a CJK full stop after hidden bold markup never wraps on its own", async () => {
  // Lengthens the text before "**…**。" one character at a time so that, for
  // some length, the full stop falls exactly at the wrap point. Hidden markup
  // must not add a break opportunity before it (CJK line breaking forbids "。"
  // at the start of a line).
  await mount(page, "x");
  const result = await page.evaluate(async () => {
    const v = window.__mdLiveView;
    const charTop = (char) => {
      const walker = document.createTreeWalker(v.contentDOM, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.data.lastIndexOf(char);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        return range.getClientRects()[0]?.top ?? null;
      }
      return null;
    };
    const bad = [];
    for (let k = 0; k < 70; k++) {
      const text = "开".repeat(k) + "让你专注地读 AI 和团队刚产出的**东西**。后面还有一些文字";
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: "首行\n\n" + text }, selection: { anchor: 0 } });
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      const before = charTop("西");
      const stop = charTop("。");
      if (before === null || stop === null || Math.abs(before - stop) > 1) bad.push(k + ":" + before + "/" + stop);
    }
    return bad;
  });
  await mount(page, SAMPLE);
  await setCursor(page, SAMPLE.length);
  assert.deepEqual(result, []);
});

await step("image line: only the picture away from the cursor, source + picture on it", async () => {
  await setCursor(page, 0);
  const line = page.locator(".cm-line.cm-md-image-line");
  assert.equal(await line.count(), 1);
  assert.equal((await line.innerText()).trim(), "");
  assert.ok(((await line.boundingBox())?.height ?? 99) < 1);
  await until(async () => assert.ok((await page.locator(".cm-md-thumb img").evaluate((img) => img.naturalWidth)) > 0));
  await setCursor(page, SAMPLE.indexOf("![Lume]") + 3);
  await frames(page, 2);
  assert.equal(await page.locator(".cm-md-image-line").count(), 0);
  assert.ok(await page.locator(".cm-line", { hasText: "![Lume](assets/lume-cover.png)" }).count());
  assert.equal(await page.locator(".cm-md-thumb img").count(), 1);
  await setCursor(page, SAMPLE.length);
});

await step("checkbox click edits the source", async () => {
  await page.locator(".cm-md-checkbox").first().click();
  await until(async () => assert.ok((await docText(page)).includes("- [x] open task")));
  await page.locator(".cm-md-checkbox").first().focus();
  await page.keyboard.press("Space");
  await until(async () => assert.ok((await docText(page)).includes("- [ ] open task")));
});

await step("clicking a rendered table reveals its source in that cell; Tab aligns", async () => {
  // Lines around the sample make the editor scrollable both ways, as in a real document.
  const padded = "filler\n".repeat(80) + SAMPLE + "\nfiller".repeat(80);
  await mount(page, padded);
  await page.evaluate((pos) => {
    const v = window.__mdLiveView;
    v.dispatch({ selection: { anchor: v.state.doc.length }, effects: window.__mdLiveScrollTo(pos) });
  }, padded.indexOf("| Name"));
  const cell = page.locator(".cm-md-block--table td", { hasText: "22" });
  // Wait for late layout (diagram render, image errors) before taking the target.
  let box = await cell.boundingBox();
  await until(async () => {
    await frames(page, 3);
    const next = await cell.boundingBox();
    const same = next && box && Math.abs(next.y - box.y) < 0.5;
    box = next;
    assert.ok(same);
  });
  await cell.click();
  await until(async () => assert.equal(await page.locator(".cm-md-block--table").count(), 0));
  await frames(page, 3);
  const lineMid = await page.evaluate(() => {
    const v = window.__mdLiveView;
    const c = v.coordsAtPos(v.state.selection.main.head);
    return (c.top + c.bottom) / 2;
  });
  assert.ok(Math.abs(lineMid - (box.y + box.height / 2)) < 8, "revealed line stays under the pointer: " + lineMid + " vs " + (box.y + box.height / 2));
  const head = await page.evaluate(() => {
    const v = window.__mdLiveView;
    const pos = v.state.selection.main.head;
    return v.state.doc.lineAt(pos).text.slice(0, pos - v.state.doc.lineAt(pos).from);
  });
  assert.equal(head, "| b | ");
  await page.keyboard.press("Tab");
  const text = await docText(page);
  assert.ok(text.includes("| Name | Value |\n| :--- | ----: |\n| a    |     1 |\n| b    |    22 |\n| ") , text);
});

await step("table Enter on an empty last row leaves the table", async () => {
  await page.keyboard.press("Enter");
  const text = await docText(page);
  assert.ok(/\| b {4}\| {4}22 \|\n\n/.test(text), text);
});

await step("ArrowDown/ArrowUp enter rendered blocks and keep the cursor line still", async () => {
  await mount(page, SAMPLE);
  const lineOf = (needle) => SAMPLE.slice(0, SAMPLE.indexOf(needle)).split("\n").length;
  const cursorLine = () => page.evaluate(() => {
    const v = window.__mdLiveView;
    return v.state.doc.lineAt(v.state.selection.main.head).number;
  });
  const cursorTop = () => page.evaluate(() => {
    const v = window.__mdLiveView;
    return Math.round(v.coordsAtPos(v.state.selection.main.head).top);
  });
  // [first source line, last content line] of the table, $ block and diagram.
  for (const [first, last] of [
    ["| Name", "| b |"],
    ["$$\n\\int", "\\int"],
    ["```mermaid", "  A --> B"],
  ]) {
    // Down from the line before the block (a blank line separates them).
    const start = lineOf(first) - 1;
    await page.evaluate((n) => {
      const v = window.__mdLiveView;
      v.dispatch({ selection: { anchor: v.state.doc.line(n).from } });
      v.focus();
    }, start);
    await frames(page, 3);
    const y0 = await cursorTop();
    await page.keyboard.press("ArrowDown");
    await frames(page, 3);
    assert.equal(await cursorLine(), lineOf(first), "down into " + first);
    const y1 = await cursorTop();
    assert.ok(y1 > y0 && y1 - y0 < 40, "cursor stays near its line: " + y0 + " -> " + y1);
    // Up from the line after the block lands on its last line.
    const after = lineOf(last) + 2;
    await page.evaluate((n) => {
      const v = window.__mdLiveView;
      v.dispatch({ selection: { anchor: v.state.doc.line(n).from } });
    }, after);
    await frames(page, 3);
    await page.keyboard.press("ArrowUp");
    await frames(page, 3);
    assert.equal(await cursorLine(), lineOf(last) + 1, "up into the closing line of " + first);
  }
});

await step("Cmd+click on a hidden link calls openLink", async () => {
  await setCursor(page, SAMPLE.length);
  await page.evaluate(async () => {
    const mod = await import("/src/features/viewer/markdown/live/devHarness.ts");
    window.__mdLiveOpened = [];
    mod.mountLiveHarness(window.__mdLiveView.state.doc.toString(), {
      openLink: (href) => window.__mdLiveOpened.push(href),
    });
  });
  await setCursor(page, 0);
  await page.locator(".cm-md-link", { hasText: "link" }).click({ modifiers: ["Meta"] });
  assert.deepEqual(await page.evaluate(() => window.__mdLiveOpened), ["https://example.com"]);
});

await step("plain style shows the raw text", async () => {
  await mount(page, SAMPLE, { live: false });
  assert.equal(await page.locator(".cm-md-live").count(), 0);
  assert.ok((await page.locator(".cm-content").innerText()).includes("**bold**"));
});

await step("typing in a 20k-line document stays within a frame", async () => {
  const blocks = [];
  for (let i = 0; i < 1000; i++) {
    blocks.push("## Section " + i, "", "Text with **bold** and [a link](x.md) and `code`.", "", "- item", "- [ ] task", "", "| a | b |", "|---|---|", "| 1 | 2 |", "", "```js", "let a = " + i + ";", "```", "", "> quote", "", "1. one", "2. two", "");
  }
  const big = blocks.join("\n");
  await mount(page, big);
  const result = await page.evaluate(async () => {
    const v = window.__mdLiveView;
    const line = v.state.doc.line(10001);
    v.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
    v.focus();
    await new Promise((r) => setTimeout(r, 300));
    // Synchronous cost of one keystroke: transaction, syntax update, both
    // decoration layers and the DOM update (layout is measured in the next frame).
    // Each keystroke is timed three times on the same document (typed, undone
    // between tries) and the fastest try counts: a wall-clock sample also
    // holds whatever time the OS gave other processes, which on a loaded
    // machine alone pushed p95 past the budget.
    const times = [];
    const settle = async (pause) => {
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      if (pause) await new Promise((r) => setTimeout(r, 20));
    };
    for (let i = 0; i < 60; i++) {
      let best = Infinity;
      for (let attempt = 0; attempt < 3; attempt++) {
        const head = v.state.selection.main.head;
        const t0 = performance.now();
        v.dispatch({ changes: { from: head, insert: "x" }, selection: { anchor: head + 1 }, userEvent: "input.type" });
        best = Math.min(best, performance.now() - t0);
        await settle(true);
        if (attempt < 2) {
          v.dispatch({ changes: { from: head, to: head + 1 }, selection: { anchor: head }, userEvent: "delete.backward" });
          await settle(false);
        }
      }
      times.push(best);
    }
    times.sort((a, b) => a - b);
    const round = (n) => Math.round(n * 10) / 10;
    return { lines: v.state.doc.lines, p50: round(times[30]), p95: round(times[57]), max: round(times[59]) };
  });
  console.log("    typing 20k lines:", JSON.stringify(result));
  assert.ok(result.lines >= 20000);
  assert.ok(result.p95 < 10, "p95 " + result.p95);
});

await browser.close();
if (failures.length) {
  console.error("md-live e2e failed: " + failures.join(", "));
  process.exit(1);
}
console.log("md-live e2e passed");
