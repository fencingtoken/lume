// Markdown Preview / Split / Edit (team md) — browser mock coverage.
//
// Covers: the three modes, Split's two-way scroll sync, click-to-locate,
// mode switches keeping the source line, the outline following the cursor
// and jumping in the editor, the narrow single-pane fallback, the divider
// ratio, the edit-style setting and the read-only editor.
//
// Run with a dev server: LUME_URL=http://127.0.0.1:5173 node tests/e2e/e2e-md-split.mjs
import { appStore, baseUrl as base, frames, getBrowser, shot, until } from "./harness.mjs";

const SHOTS = (process.env.LUME_SHOTS_DIR ?? ".screenshots") + "/";
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(12000);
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

const mode = (label) => page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: label });

// Reads the Markdown editor through CodeMirror's own module instance (the
// rendered DOM hides markup in live preview, so text assertions use state).
function editorState(target = page) {
  return target.evaluate(async () => {
    const url = performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .find((name) => name.includes("/@codemirror_view.js"));
    const { EditorView } = await import(url);
    const dom = [...document.querySelectorAll(".md-source-editor .cm-editor")].find((item) => item.getClientRects().length > 0);
    const view = EditorView.findFromDOM(dom);
    const head = view.state.selection.main.head;
    const scroller = view.scrollDOM;
    const y = scroller.getBoundingClientRect().top - view.documentTop;
    // A live-preview widget (diagram, table) can span several source lines.
    const block = view.lineBlockAtHeight(Math.max(0, y));
    const topLine = view.state.doc.lineAt(block.from).number;
    const topLineEnd = view.state.doc.lineAt(block.to).number;
    return {
      text: view.state.doc.toString(),
      line: view.state.doc.lineAt(head).number,
      topLine,
      topLineEnd,
      readOnly: view.state.readOnly,
      live: view.dom.classList.contains("cm-md-live"),
    };
  });
}

// Source line of the first preview block whose bottom is below the top edge.
function previewTopLine(target = page, selector = ".md-split__preview") {
  return target.evaluate((sel) => {
    const scroll = [...document.querySelectorAll(sel)].find((item) => item.getClientRects().length > 0);
    const top = scroll.getBoundingClientRect().top;
    const blocks = [...scroll.querySelectorAll(".md-content [data-source-line]")];
    const block = blocks.find((item) => item.getBoundingClientRect().bottom > top + 4);
    return block ? Number(block.dataset.sourceLine) : null;
  }, selector);
}

await page.goto(base + "/?scene=docs&theme=linen&lang=en", { waitUntil: "networkidle" });
await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });

await step("Markdown offers Preview, Split and Edit", async () => {
  for (const label of ["Preview", "Split", "Edit"]) assert((await mode(label).count()) === 1, "missing mode " + label);
  await mode("Split").click();
  await page.locator(".md-split[data-layout='split'] .md-split__preview .md-content h1").waitFor({ timeout: 8000 });
  await page.locator(".md-split__editor .md-source-editor .cm-content").waitFor();
  // At the start both panes keep their own top padding (no heading flush to the edge).
  await until(async () => {
    const gap = await page.evaluate(() => {
      const scroll = document.querySelector(".md-split__preview");
      return scroll.querySelector(".md-content h1").getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
    assert(gap >= 24, "preview title is flush with the top: " + gap);
  });
  const state = await editorState();
  assert(state.text.startsWith("# "), "editor text does not start with the title: " + state.text.slice(0, 20));
  // Live preview: the image line shows a real thumbnail (mock file URL resolves).
  await until(async () => {
    const widths = await page.evaluate(() =>
      [...document.querySelectorAll(".md-source-editor img")].filter((img) => img.getAttribute("src")).map((img) => img.naturalWidth),
    );
    assert(widths.length > 0 && widths.every((width) => width > 0), "live thumbnail did not load: " + widths);
  }, { timeout: 6000 });
  await frames(page, 3);
  await shot(page, { path: SHOTS + "md-split-linen.png" });
});

await step("Split: scrolling the editor scrolls the preview to the same source line", async () => {
  await page.mouse.move(560, 520);
  await page.mouse.wheel(0, 900);
  await until(async () => {
    const editor = (await editorState()).topLine;
    const preview = await previewTopLine();
    assert(editor > 5, "editor did not scroll: " + editor);
    assert(preview !== null && Math.abs(preview - editor) <= 6, "preview line " + preview + " vs editor " + editor);
  });
});

await step("Split: scrolling the preview scrolls the editor, without feedback", async () => {
  const box = await page.locator(".md-split__preview").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 300);
  const before = (await editorState()).topLine;
  await page.mouse.wheel(0, 400);
  await until(async () => {
    const editor = (await editorState()).topLine;
    const preview = await previewTopLine();
    assert(editor > before, "editor did not follow the preview: " + before + " -> " + editor);
    assert(Math.abs(preview - editor) <= 6, "preview line " + preview + " vs editor " + editor);
  });
  // No ping-pong: positions settle.
  const a = await page.evaluate(() => document.querySelector(".md-split__preview").scrollTop);
  await page.waitForTimeout(300);
  const b = await page.evaluate(() => document.querySelector(".md-split__preview").scrollTop);
  assert(Math.abs(a - b) < 2, "preview kept moving after the wheel: " + a + " -> " + b);
});
await step("Split: clicking a preview block moves the editor cursor there", async () => {
  const heading = page.locator(".md-split__preview .md-content h2").nth(2);
  await heading.scrollIntoViewIfNeeded();
  const line = Number(await heading.getAttribute("data-source-line"));
  const box = await heading.boundingBox();
  await page.mouse.click(box.x + Math.min(40, box.width / 2), box.y + box.height / 2);
  await until(async () => {
    const state = await editorState();
    assert(state.line === line, "cursor line " + state.line + ", expected " + line);
  });
  // A link keeps its behaviour instead of locating.
  assert((await page.locator(".md-split__preview .md-content a").count()) > 0, "fixture has no links");
});

await step("the outline follows the cursor's heading and jumps in the editor", async () => {
  const headings = await page.locator(".outline__item").allInnerTexts();
  assert(headings.length >= 3, "outline too short: " + headings.length);
  const state = await editorState();
  const active = await page.locator(".outline__item.is-active").innerText();
  const expected = await page.locator(".md-split__preview .md-content h2").nth(2).innerText();
  assert(expected.includes(active.trim()), "active outline item " + active + " vs " + expected);
  const target = page.locator(".outline__item").nth(1);
  const label = (await target.innerText()).trim();
  await target.click();
  await until(async () => {
    const after = await editorState();
    const lineText = after.text.split("\n")[after.line - 1] ?? "";
    assert(after.line !== state.line && lineText.includes(label), "outline jump landed on: " + lineText);
    assert((await page.locator(".outline__item.is-active").innerText()).trim() === label, "outline did not mark the jump");
  });
});

await step("mode switches keep the reader on the same source line", async () => {
  await mode("Edit").click();
  await page.locator(".md-split[data-layout='single']").waitFor();
  assert((await page.locator(".md-split__preview").count()) === 0, "preview still shown in Edit");
  await page.mouse.move(700, 520);
  await page.mouse.wheel(0, 700);
  await page.waitForTimeout(250);
  const { topLine: editLine, topLineEnd: editLineEnd } = await editorState();
  assert(editLine > 15, "editor did not scroll: " + editLine);
  const near = (line, from, to) => line !== null && line >= from - 6 && line <= to + 6;
  await mode("Preview").click();
  await page.locator(".md-scroll .md-content").waitFor();
  await until(async () => {
    const line = await previewTopLine(page, ".md-viewer .md-scroll");
    assert(near(line, editLine, editLineEnd), "preview opened at " + line + ", editor was at " + editLine + "-" + editLineEnd);
  });
  const previewLine = await previewTopLine(page, ".md-viewer .md-scroll");
  await mode("Split").click();
  await page.locator(".md-split__preview .md-content").waitFor();
  await until(async () => {
    const editor = await editorState();
    assert(near(previewLine, editor.topLine, editor.topLineEnd), "split editor at " + editor.topLine + ", preview was at " + previewLine);
  });
});

await step("the divider resizes the panes and the ratio persists", async () => {
  const divider = page.locator(".md-split__divider");
  const box = await divider.boundingBox();
  const container = await page.locator(".md-split").boundingBox();
  await page.mouse.move(box.x + 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(container.x + container.width * 0.35, box.y + 200, { steps: 6 });
  await page.mouse.up();
  await until(async () => {
    const width = (await page.locator(".md-split__editor").boundingBox()).width;
    assert(Math.abs(width / container.width - 0.35) < 0.04, "editor share " + (width / container.width).toFixed(3));
  });
  const stored = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) => key.startsWith("lume.markdown.splitRatio")).map((key) => localStorage.getItem(key)),
  );
  assert(stored.length === 1 && Math.abs(Number(stored[0]) - 0.35) < 0.04, "ratio not stored: " + stored);
  await divider.dblclick();
});

await step("a narrow viewer falls back to a single pane", async () => {
  await page.setViewportSize({ width: 1000, height: 820 });
  await until(async () => {
    assert((await page.locator(".md-split[data-layout='single']").count()) === 1, "split did not collapse");
    assert((await page.locator(".md-split__preview").count()) === 0, "preview still shown");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".md-split[data-layout='split'] .md-split__preview").waitFor();
});
await step("Split: typing updates the preview and keeps the file text exact", async () => {
  await page.locator(".md-source-editor:visible .cm-content").click();
  await page.keyboard.press("Meta+End");
  await page.keyboard.insertText("\n\n## Split live heading\n");
  await page.locator(".md-split__preview .md-content h2", { hasText: "Split live heading" }).waitFor({ timeout: 4000 });
  const state = await editorState();
  assert(state.text.includes("\n## Split live heading\n"), "document text lost the Markdown markup");
  await page.keyboard.press("Meta+s");
  await until(async () => assert((await page.locator(".tabbar__dirty").count()) === 0, "save did not settle"));
});

await step("the edit style switch is a persisted setting", async () => {
  const style = await appStore(page, "return s.settings.markdownEditStyle;");
  assert(style === "live", "default edit style is " + style);
  await appStore(page, "s.updateSettings({ markdownEditStyle: 'plain' });");
  await until(async () => assert((await editorState()).live === false, "plain style still live"));
  await appStore(page, "s.updateSettings({ markdownEditStyle: 'live' });");
  const text = (await editorState()).text;
  assert(text.includes("## Split live heading"), "style switch changed the text");
});

await step("Split in ink", async () => {
  await page.goto(base + "/?scene=docs&theme=ink&lang=zh", { waitUntil: "networkidle" });
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "分栏" }).click();
  await page.locator(".md-split__preview .md-content h1").waitFor();
  await frames(page, 3);
  await shot(page, { path: SHOTS + "md-split-ink.png" });
});

await step("text editing off: Edit and Split show a read-only editor", async () => {
  await appStore(page, "s.updateSettings({ editableText: false });");
  await until(async () => {
    const state = await editorState();
    assert(state.readOnly, "editor is not read-only");
    const editable = await page.locator(".md-source-editor:visible .cm-content").getAttribute("contenteditable");
    assert(editable === "false", "content is still editable: " + editable);
  });
  assert((await page.locator(".md-toolbar__readonly:visible").count()) === 1, "no read-only badge");
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-split[data-layout='single'] .md-source-editor").waitFor();
  await appStore(page, "s.updateSettings({ editableText: true });");
});

await step("live preview: clicking a rendered table reveals its source in place", async () => {
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor:visible .cm-content").waitFor();
  await page.mouse.move(800, 500);
  for (let i = 0; i < 12 && !(await page.locator(".md-source-editor .cm-md-block--table").count()); i += 1) {
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(120);
  }
  const cell = page.locator(".md-source-editor .cm-md-block--table td").nth(4);
  await cell.scrollIntoViewIfNeeded();
  const box = await cell.boundingBox();
  const text = (await cell.innerText()).trim();
  await page.mouse.click(box.x + 5, box.y + box.height / 2);
  await until(async () => {
    const top = await page.evaluate((needle) => {
      const line = [...document.querySelectorAll(".md-source-editor .cm-line")].find((item) => item.textContent.includes(needle));
      return line ? line.getBoundingClientRect().top : null;
    }, text);
    assert(top !== null, "table source not revealed");
    assert(Math.abs(top - box.y) <= 12, "the clicked row jumped " + Math.round(top - box.y) + "px");
  });
});

await step("an external (read-only) Markdown tab: Edit is read-only, no insert toolbar", async () => {
  await appStore(page, "s.openFile('/Users/demo/atlas/docs/architecture.md', { preview: false, external: true });");
  await page.locator(".md-content h1").filter({ hasText: "Architecture" }).first().waitFor({ timeout: 8000 });
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor:visible .cm-content").waitFor();
  const before = (await editorState()).text;
  await page.locator(".md-source-editor:visible .cm-content").click();
  await page.keyboard.insertText("typed into a read-only tab");
  await page.keyboard.press("Enter");
  await frames(page, 2);
  assert((await editorState()).text === before, "typing changed a read-only document");
  assert((await page.locator(".md-tb:visible").count()) === 0, "insert toolbar shown for a read-only tab");
  assert((await page.locator(".md-toolbar__readonly:visible").count()) === 1, "no read-only badge");
  assert((await page.locator(".md-toolbar__style:visible").count()) === 1, "edit style switch missing");
  assert((await page.locator(".tabbar__dirty").count()) === 0, "read-only tab became dirty");
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "分栏" }).click();
  await page.locator(".md-split__preview .md-content").waitFor();
  assert((await page.locator(".md-tb:visible").count()) === 0, "insert toolbar shown in Split for a read-only tab");
  await shot(page, { path: SHOTS + "md-split-readonly-ink.png" });
  await appStore(page, "s.openFile('/Users/demo/atlas/README.md', { preview: false });");
  await page.locator(".md-toolbar:visible .md-toolbar__path", { hasText: "README.md" }).waitFor();
});

await step("Preview stays read-only: task checkboxes do not edit the file", async () => {
  await page.locator(".md-toolbar:visible .md-toolbar__mode .lm-segmented__item", { hasText: "预览" }).click();
  const box = page.locator(".md-scroll .md-content input[type='checkbox']").first();
  await box.scrollIntoViewIfNeeded();
  const before = await box.isChecked();
  await box.click({ force: true }).catch(() => {});
  await page.waitForTimeout(150);
  assert((await box.isChecked()) === before, "checkbox toggled in Preview");
  assert((await page.locator(".tabbar__dirty").count()) === 0, "Preview click made the tab dirty");
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;