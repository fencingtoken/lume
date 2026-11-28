// Editable text files (task-29) — browser mock coverage.
//
// Covers: editable code viewer, dirty tab dot, Cmd+S save, disk re-read,
// CONFLICT banner with Reload/Overwrite, stale external change, close-discard
// confirmation, Markdown Edit/Preview editing + save, document width modes,
// wide code/table breakout, the full-width source pane at 980px and the
// read-only fallback when text editing is disabled.
//
// Run with the shared dev server: node scripts/e2e-edit.mjs
import { appStore, baseUrl as base, clipboardPermissions, frames, getBrowser, shot, until, gotoApp } from "./harness.mjs";

const ATLAS = "/Users/demo/atlas";
const CODE_FILE = ATLAS + "/src/main.rs";
const README = ATLAS + "/README.md";
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  permissions: clipboardPermissions,
});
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

async function goto(path) {
  await gotoApp(page, base + path);
}

// The editor mounts before the file text arrives; wait for the text itself.
async function waitCodeEditor(target = page) {
  await target.locator(".cm-content").first().waitFor({ timeout: 15000 });
  await until(async () => {
    const text = await target.locator(".cm-content").first().innerText();
    if (!text.trim()) throw new Error("code editor stayed empty");
  }, { timeout: 8000 });
}

async function codeText() {
  return page.locator(".cm-content").first().innerText();
}

async function dirtyDots() {
  return page.locator(".tabbar__dirty").count();
}

async function typeInCode(text) {
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(text);
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 });
}

// A save either clears the dirty dot or raises a conflict banner.
async function saveWithShortcut(target = page) {
  await target.keyboard.press("Meta+s");
  await until(async () => {
    const dirty = await target.locator(".tabbar__dirty").count();
    const conflict = await target.locator(".is-conflict").count();
    if (dirty !== 0 && conflict === 0) throw new Error("save did not settle");
  });
}

async function readClipboard(expected) {
  return until(async () => {
    const text = await page.evaluate(() => navigator.clipboard.readText());
    if (!expected(text)) throw new Error("clipboard=" + text);
    return text;
  }).catch(() => page.evaluate(() => navigator.clipboard.readText()));
}

/* ------------------------------------------------------------------ */
/* 1. Code files are editable by default                              */
/* ------------------------------------------------------------------ */
await step("code files open in an editable CodeMirror", async () => {
  await goto("/?scene=code&theme=ink&lang=zh");
  await waitCodeEditor();
  const contenteditable = await page.locator(".cm-content").first().getAttribute("contenteditable");
  if (contenteditable !== "true") throw new Error("CodeMirror is not editable: " + contenteditable);
  if ((await page.locator('.code-toolbar button[aria-label="保存"]').count()) !== 1) {
    throw new Error("save button missing from the code toolbar");
  }
});

await step("typing marks the tab dirty and Cmd+S saves it", async () => {
  await typeInCode("// e2e-save-marker");
  if ((await dirtyDots()) !== 1) throw new Error("dirty dot missing after typing");
  await shot(page, { path: ".screenshots/edit-code-dirty-ink.png" });
  await saveWithShortcut();
  const saved = await page.locator(".code-save-state").first().innerText().catch(() => "");
  if (!saved.includes("已保存")) throw new Error("no saved status: " + saved);
  if ((await dirtyDots()) !== 0) throw new Error("tab stayed dirty after save");
});

await step("saved text is read back from the (mock) disk", async () => {
  await goto("/?scene=code&theme=ink&lang=zh");
  await waitCodeEditor();
  const text = await codeText();
  if (!text.includes("e2e-save-marker")) throw new Error("saved edit did not survive a reload");
  if ((await dirtyDots()) !== 0) throw new Error("reloaded tab is dirty");
});

/* ------------------------------------------------------------------ */
/* 2. Conflict handling                                               */
/* ------------------------------------------------------------------ */
await step("an external change makes Save report CONFLICT instead of overwriting", async () => {
  await page.evaluate((path) => window.__lumeMockTouch?.(path), CODE_FILE);
  await typeInCode("// e2e-local-edit");
  await saveWithShortcut();
  await page.locator(".code-banner.is-conflict").waitFor({ timeout: 5000 });
  const text = await codeText();
  if (!text.includes("e2e-local-edit")) throw new Error("local edit was lost before the user decided");
  if ((await dirtyDots()) !== 1) throw new Error("conflict cleared the dirty flag");
  await shot(page, { path: ".screenshots/edit-conflict-ink.png" });
});

await step("Reload from disk discards the local edit", async () => {
  await page.locator(".code-banner.is-conflict button", { hasText: "从磁盘重新加载" }).click();
  await until(async () => {
    if ((await page.locator(".code-banner.is-conflict").count()) !== 0) throw new Error("conflict banner stayed");
    const text = await codeText();
    if (text.includes("e2e-local-edit")) throw new Error("reload kept the discarded local text");
    if (!text.includes("e2e-save-marker")) throw new Error("reload lost the saved disk text");
    if ((await dirtyDots()) !== 0) throw new Error("reload left the tab dirty");
  });
});

await step("Overwrite keeps the local text and clears the conflict", async () => {
  await page.evaluate((path) => window.__lumeMockTouch?.(path), CODE_FILE);
  await typeInCode("// e2e-overwrite");
  await saveWithShortcut();
  await page.locator(".code-banner.is-conflict").waitFor({ timeout: 5000 });
  await page.locator(".code-banner.is-conflict button", { hasText: "覆盖保存" }).click();
  await until(async () => {
    if ((await page.locator(".code-banner.is-conflict").count()) !== 0) throw new Error("conflict banner stayed");
    if ((await dirtyDots()) !== 0) throw new Error("overwrite did not clear dirty");
  });
  await goto("/?scene=code&theme=ink&lang=zh");
  await waitCodeEditor();
  if (!(await codeText()).includes("e2e-overwrite")) throw new Error("overwrite did not reach the file");
});

/* ------------------------------------------------------------------ */
/* 3. Watcher must not reload a dirty tab                             */
/* ------------------------------------------------------------------ */
await step("an external watcher event with unsaved edits shows a stale notice", async () => {
  await typeInCode("// e2e-stale-marker");
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("lume:fs-change", {
        detail: { workspace: "/Users/demo/atlas", paths: ["src/main.rs"], kind: "modified" },
      }),
    );
  });
  await page.locator(".code-banner.is-stale").waitFor({ timeout: 5000 });
  const text = await codeText();
  if (!text.includes("e2e-stale-marker")) throw new Error("dirty tab was reloaded under the writer");
  await shot(page, { path: ".screenshots/edit-stale-ink.png" });
  await page.locator(".code-banner.is-stale button", { hasText: "继续编辑" }).click();
  await page
    .locator(".code-banner.is-stale")
    .waitFor({ state: "detached", timeout: 5000 })
    .catch(() => {
      throw new Error("stale banner did not dismiss");
    });
});

/* ------------------------------------------------------------------ */
/* 4. Close confirmation                                              */
/* ------------------------------------------------------------------ */
await step("closing a dirty tab asks before discarding", async () => {
  if ((await dirtyDots()) === 0) await typeInCode("// e2e-close-dirty");
  let asked = false;
  page.once("dialog", (dialog) => {
    asked = true;
    void dialog.dismiss();
  });
  await page.locator(".tabbar__close").first().click();
  await until(async () => {
    if (!asked) throw new Error("no confirm dialog when closing a dirty tab");
  });
  // The cancel is confirmed once the page has handled the dismissed dialog.
  await frames(page);
  if ((await page.locator(".tabbar__tab").count()) !== 1) throw new Error("tab closed despite the cancel");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.locator(".tabbar__close").first().click();
  await until(async () => {
    if ((await page.locator(".tabbar__tab").count()) !== 0) throw new Error("tab did not close after confirming");
  });
});

/* ------------------------------------------------------------------ */
/* 4b. Lume context menu replaces the WebView's native menu           */
/* ------------------------------------------------------------------ */
await step("right-click in code opens the localized Lume menu", async () => {
  await goto("/?scene=code&theme=ink&lang=zh");
  await waitCodeEditor();
  await page.locator(".cm-content").first().click({ button: "right" });
  await page.locator(".lm-menu").waitFor({ timeout: 5000 });
  const labels = (await page.locator(".lm-menu__item").allInnerTexts()).join(" | ");
  for (const expected of ["复制", "剪切", "粘贴", "全选", "在文件中查找", "跳转到行", "复制路径", "复制相对路径", "在访达中显示", "用默认应用打开"]) {
    if (!labels.includes(expected)) throw new Error("menu is missing " + expected + ": " + labels);
  }
  await shot(page, { path: ".screenshots/edit-context-ink.png" });
});

await step("menu copy path writes the clipboard and typing still works", async () => {
  await page.locator(".lm-menu__item", { hasText: "复制路径" }).click();
  const clipboard = await readClipboard((text) => text === CODE_FILE);
  if (clipboard !== CODE_FILE) throw new Error("clipboard=" + clipboard);
  await typeInCode("// e2e-after-menu");
  if ((await dirtyDots()) !== 1) throw new Error("typing stopped working after the context menu");
  await page.keyboard.press("Meta+a");
  await page.keyboard.press("Meta+c");
  const copied = await readClipboard((text) => text.includes("e2e-after-menu"));
  if (!copied.includes("e2e-after-menu")) throw new Error("Meta+C did not copy the selection");
});

/* ------------------------------------------------------------------ */
/* 5. Markdown Edit / Preview                                         */
/* ------------------------------------------------------------------ */
await step("Markdown offers Preview and Edit, and edit mode is a real editor", async () => {
  await goto("/?scene=docs&theme=ink&lang=zh");
  await page.locator(".md-content h1").first().waitFor({ timeout: 15000 });
  const edit = page.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" });
  await edit.first().waitFor({ timeout: 5000 }).catch(() => {});
  if ((await edit.count()) !== 1) throw new Error("Markdown has no Edit toggle");
  await edit.click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 8000 });
  const contenteditable = await page.locator(".md-source-editor .cm-content").getAttribute("contenteditable");
  if (contenteditable !== "true") throw new Error("Markdown source editor is not editable");
  if ((await page.locator(".md-content").count()) !== 0) throw new Error("preview still rendered in edit mode");
});

await step("Markdown edits save and re-render in Preview", async () => {
  await page.locator(".md-source-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\n## E2E markdown heading");
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});
  if ((await dirtyDots()) !== 1) throw new Error("Markdown edit did not mark the tab dirty");
  await saveWithShortcut();
  const saved = await page.locator(".md-toolbar .code-save-state").first().innerText().catch(() => "");
  if (!saved.includes("已保存")) throw new Error("no Markdown saved status: " + saved);
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "预览" }).click();
  await until(async () => {
    const heading = await page.locator(".md-content h2", { hasText: "E2E markdown heading" }).count();
    if (heading !== 1) throw new Error("saved Markdown heading missing from the preview");
  });
  if ((await dirtyDots()) !== 0) throw new Error("Markdown tab stayed dirty after save");
  await shot(page, { path: ".screenshots/edit-markdown-preview-ink.png" });
});

await step("Markdown preview and source expose the Lume menu", async () => {
  const box = await page.locator(".md-content").first().boundingBox();
  await page.mouse.click(box.x + 60, box.y + 40, { button: "right" });
  await page.locator(".lm-menu").waitFor({ timeout: 5000 });
  const labels = (await page.locator(".lm-menu__item").allInnerTexts()).join(" | ");
  if (labels.includes("剪切") || labels.includes("粘贴")) {
    throw new Error("preview menu should be read-only: " + labels);
  }
  if (!labels.includes("复制路径")) throw new Error("preview menu missing path actions: " + labels);
  await shot(page, { path: ".screenshots/edit-context-md-ink.png" });
  await page.locator(".lm-menu__item", { hasText: "复制相对路径" }).click();
  const relative = await readClipboard((text) => text === "README.md");
  if (relative !== "README.md") throw new Error("relative path clipboard=" + relative);

  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 8000 });
  await frames(page);
  await page.locator(".md-source-editor .cm-content").click({ button: "right" });
  await page.locator(".lm-menu").waitFor({ timeout: 5000 });
  const editLabels = (await page.locator(".lm-menu__item").allInnerTexts()).join(" | ");
  if (!editLabels.includes("在文件中查找") || !editLabels.includes("粘贴")) {
    throw new Error("source menu missing find/paste: " + editLabels);
  }
  await page.locator(".lm-menu__item", { hasText: "在文件中查找" }).click();
  await page.locator(".md-source-editor .cm-search").waitFor({ timeout: 5000 });
  // Icon buttons: the localized names live in aria-label / title.
  const panel = await page.locator(".md-source-editor .cm-search").evaluate((node) =>
    [...node.querySelectorAll("[aria-label]")].map((item) => item.getAttribute("aria-label")).join(" "),
  );
  if (!panel.includes("下一个") && !panel.includes("区分大小写")) {
    throw new Error("find panel is not localized: " + panel);
  }
  await page.keyboard.press("Escape");
  await frames(page);
  await shot(page, { path: ".screenshots/edit-context-md-edit-ink.png" });
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "预览" }).click();
  await page.locator(".md-content").first().waitFor({ timeout: 8000 });
});

await step("Markdown conflict banner offers Reload and discards local text", async () => {
  await page.evaluate((path) => window.__lumeMockTouch?.(path), README);
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" }).click();
  await page.locator(".md-source-editor .cm-content").waitFor({ timeout: 8000 });
  await frames(page);
  await page.locator(".md-source-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\n## discarded heading");
  await page.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});
  await saveWithShortcut();
  await page.locator(".md-banner.is-conflict").waitFor({ timeout: 5000 });
  await shot(page, { path: ".screenshots/edit-markdown-conflict-ink.png" });
  await page.locator(".md-banner.is-conflict button", { hasText: "从磁盘重新加载" }).click();
  await until(async () => {
    if ((await page.locator(".md-banner.is-conflict").count()) !== 0) throw new Error("Markdown conflict banner stayed");
  });
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "预览" }).click();
  await until(async () => {
    if ((await page.locator(".md-content h2", { hasText: "discarded heading" }).count()) !== 0) {
      throw new Error("discarded Markdown edit leaked into the preview");
    }
    if ((await page.locator(".md-content h2", { hasText: "E2E markdown heading" }).count()) !== 1) {
      throw new Error("saved Markdown heading disappeared after reload");
    }
  });
});

/* ------------------------------------------------------------------ */
/* 6. Width modes and wide content breakout                           */
/* ------------------------------------------------------------------ */
const width = (selector) =>
  page.locator(selector).last().evaluate((element) => Math.round(element.getBoundingClientRect().width));

await step("narrow keeps one centred column for prose, code and tables", async () => {
  await until(async () => {
    const prose = await width(".md-content > p");
    const code = await width(".md-content > .md-code");
    const table = await width(".md-content > .md-table-wrap");
    if (Math.abs(code - prose) > 2 || Math.abs(table - prose) > 2) {
      throw new Error("narrow blocks disagree: prose=" + prose + " code=" + code + " table=" + table);
    }
  });
});

await step("wide is wider than narrow", async () => {
  const narrow = await width(".md-content > p");
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "宽" }).first().click();
  await until(async () => {
    const wide = await width(".md-content > p");
    // With the outline open, "wide" can already be capped by the viewer width;
    // the invariant is that it never becomes narrower than "narrow".
    if (!(wide > narrow)) throw new Error("wide did not widen the column: " + narrow + " -> " + wide);
  });
});

await step("full width mode widens the prose column", async () => {
  const narrowProse = await width(".md-content > p");
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "通栏" }).click();
  await until(async () => {
    const fullProse = await width(".md-content > p");
    if (!(fullProse > narrowProse + 20)) {
      throw new Error("full width did not widen the prose: " + narrowProse + " -> " + fullProse);
    }
    const fullCode = await width(".md-content > .md-code");
    const scroll = await page.locator(".md-scroll").first().evaluate((element) => element.clientWidth);
    if (fullCode < scroll - 100) throw new Error("code block is not using the full width: " + fullCode + "/" + scroll);
  });
  await shot(page, { path: ".screenshots/edit-width-full-ink.png" });
  await page.locator(".md-toolbar .lm-segmented__item", { hasText: "窄" }).click();
});

// Meta+L steps to the next theme; wait for the switch before pressing again.
async function cycleTheme() {
  const before = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.keyboard.press("Meta+l");
  await until(async () => {
    const now = await page.evaluate(() => document.documentElement.dataset.theme);
    if (now === before) throw new Error("theme did not change from " + before);
  });
}

await step("paper theme renders the editor and the new toolbar", async () => {
  await cycleTheme();
  await cycleTheme();
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "paper") throw new Error("theme=" + theme);
  await shot(page, { path: ".screenshots/edit-markdown-paper.png" });
  await cycleTheme();
  await cycleTheme();
  // A code file in Paper (and English) proves the editable toolbar follows the theme.
  await goto("/?scene=code&theme=paper&lang=en");
  await waitCodeEditor();
  await typeInCode("// paper theme edit");
  await shot(page, { path: ".screenshots/edit-code-paper.png" });
  if ((await page.locator('.code-toolbar button[aria-label="Save"]').count()) !== 1) {
    throw new Error("English save label missing");
  }
  // The context menu follows the UI language too.
  await page.locator(".cm-content").first().click({ button: "right" });
  await page.locator(".lm-menu").waitFor({ timeout: 5000 });
  const labels = (await page.locator(".lm-menu__item").allInnerTexts()).join(" | ");
  if (!labels.includes("Copy path") || !labels.includes("Find in file")) {
    throw new Error("English context menu not localized: " + labels);
  }
  await shot(page, { path: ".screenshots/edit-context-paper.png" });
  await page.keyboard.press("Escape");
  await page.locator(".lm-menu").waitFor({ state: "detached", timeout: 5000 });
});

/* ------------------------------------------------------------------ */
/* 7. 980px: source pane uses the full viewer width                   */
/* ------------------------------------------------------------------ */
await context.close();
const narrowContext = await browser.newContext({
  viewport: { width: 980, height: 760 },
  deviceScaleFactor: 2,
  permissions: clipboardPermissions,
});
const narrow = await narrowContext.newPage();
narrow.setDefaultTimeout(12000);
narrow.on("pageerror", (error) => errors.push("pageerror(narrow): " + error));
narrow.on("console", (message) => {
  if (message.type() === "error") errors.push("console(narrow): " + message.text());
});

await gotoApp(narrow, base + "/?scene=docs&theme=ink&lang=zh");
await narrow.locator(".md-content h1").first().waitFor({ timeout: 15000 });

await step("source/edit pane fills the viewer at 980px with horizontal scrolling", async () => {
  await narrow.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" }).click();
  await narrow.locator(".md-source-editor .cm-content").waitFor({ timeout: 8000 });
  await until(async () => {
    const pane = await narrow.locator(".md-editor-pane").evaluate((element) => Math.round(element.getBoundingClientRect().width));
    const viewer = await narrow.locator(".md-viewer").evaluate((element) => Math.round(element.getBoundingClientRect().width));
    if (Math.abs(pane - viewer) > 2) throw new Error("editor pane is narrower than the viewer: " + pane + "/" + viewer);
  });
  await narrow.locator(".md-source-editor .cm-content").click();
  await narrow.keyboard.press("Control+End");
  await narrow.keyboard.insertText("\nWIDE_SOURCE_LINE_" + "x".repeat(260));
  const scrollerSize = () =>
    narrow.locator(".md-source-editor .cm-scroller").evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }));
  // Live preview (the default style) reads as prose: long lines wrap.
  await until(async () => {
    const scroller = await scrollerSize();
    if (scroller.scroll > scroller.client + 2) throw new Error("live preview does not wrap: " + JSON.stringify(scroller));
  });
  // Plain text keeps the source view's behaviour: no wrap, horizontal scroll.
  await appStore(narrow, "s.updateSettings({ markdownEditStyle: 'plain' });");
  await until(async () => {
    const scroller = await scrollerSize();
    if (scroller.scroll <= scroller.client + 40) {
      throw new Error("long source line does not scroll in plain text: " + JSON.stringify(scroller));
    }
  });
  await shot(narrow, { path: ".screenshots/edit-source-980-ink.png" });
});

await step("wide code blocks wrap or scroll with the wrap toggle, never clip, at 980px", async () => {
  await narrow.keyboard.press("Control+End");
  await narrow.keyboard.insertText("\n\n```text\n" + "wide_code_token_".repeat(24) + "\n```\n");
  await narrow.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});
  await saveWithShortcut(narrow);
  await narrow.locator(".md-toolbar .lm-segmented__item", { hasText: "预览" }).click();
  // The preview lays out the new fence and mermaid asynchronously. Wrapping
  // is on by default, so the long line breaks inside the block.
  await until(() => checkWideMetrics(true), { timeout: 8000 });
  await narrow.locator(".md-content .md-code", { hasText: "wide_code_token_" }).scrollIntoViewIfNeeded();
  await shot(narrow, { path: ".screenshots/edit-wide-wrap-980-ink.png" });
  // The toolbar wrap toggle switches code blocks (and tables) to horizontal scroll.
  const wrapToggle = narrow.locator(".md-toolbar button[aria-label='长内容自动换行']");
  await wrapToggle.click();
  await until(() => checkWideMetrics(false), { timeout: 5000 });
  await narrow.locator(".md-content .md-code", { hasText: "wide_code_token_" }).scrollIntoViewIfNeeded();
  await shot(narrow, { path: ".screenshots/edit-wide-980-ink.png" });
  await wrapToggle.click();
  await until(() => checkWideMetrics(true), { timeout: 5000 });
});

async function checkWideMetrics(wrapped) {
  const metrics = await narrow.evaluate(() => {
    const codes = Array.from(document.querySelectorAll(".md-content .md-code"));
    const code = codes.find((item) => (item.textContent ?? "").includes("wide_code_token_")) ?? codes[codes.length - 1];
    const pre = code?.querySelector(".md-code__pre");
    const docs = document.querySelector(".md-doc");
    const prose = document.querySelector(".md-content > p");
    const mermaid = document.querySelector(".md-content .md-mermaid");
    return {
      pre: pre ? { client: pre.clientWidth, scroll: pre.scrollWidth, height: pre.clientHeight } : null,
      codeWidth: code ? Math.round(code.getBoundingClientRect().width) : 0,
      proseWidth: prose ? Math.round(prose.getBoundingClientRect().width) : 0,
      docWidth: docs ? Math.round(docs.getBoundingClientRect().width) : 0,
      mermaidWidth: mermaid ? Math.round(mermaid.getBoundingClientRect().width) : 0,
    };
  });
  if (!metrics.pre) throw new Error("wide code block missing");
  if (wrapped) {
    // Wrapped: nothing overflows and the 384-character token spans several rows.
    if (metrics.pre.scroll > metrics.pre.client + 1 || metrics.pre.height < 80) {
      throw new Error("wide code block did not wrap: " + JSON.stringify(metrics.pre));
    }
  } else if (metrics.pre.scroll <= metrics.pre.client + 40) {
    throw new Error("wide code block is clipped instead of scrolling: " + JSON.stringify(metrics.pre));
  }
  if (!(metrics.codeWidth >= metrics.docWidth - 100)) {
    throw new Error("code block did not use the full document width at 980px: " + JSON.stringify(metrics));
  }
  if (!(metrics.mermaidWidth >= metrics.docWidth - 100)) {
    throw new Error("mermaid block did not use the full document width: " + JSON.stringify(metrics));
  }
}

/* ------------------------------------------------------------------ */
/* 8. Disabling text editing returns read-only viewers                */
/* ------------------------------------------------------------------ */
// Flips the "enable text editing" switch through the settings search and
// closes the modal once the switch reports its new state.
async function toggleTextEditing() {
  await narrow.keyboard.press("Meta+,");
  await narrow.locator(".settings-modal").waitFor({ timeout: 6000 });
  await narrow.locator(".settings-search__field input").fill("文本编辑");
  const toggle = narrow.locator(".settings-row", { hasText: "启用文本编辑" }).first().locator("button[role=switch]");
  const before = await toggle.getAttribute("aria-checked");
  await toggle.click();
  await until(async () => {
    if ((await toggle.getAttribute("aria-checked")) === before) throw new Error("switch did not flip");
  }, { timeout: 8000 });
  // The toggle click writes a setting, which re-renders the modal; on WebKit a
  // single Escape pressed between the old key handler's cleanup and the new
  // one's registration can be lost, leaving the modal open (fast-tier flake).
  // Press it again while it is still there; the wait below still asserts it
  // closed. The longer timeout covers a busy worker, not a weaker check.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await narrow.keyboard.press("Escape");
    if ((await narrow.locator(".settings-modal").count()) === 0) break;
    await frames(narrow, 2);
  }
  await narrow.locator(".settings-modal").waitFor({ state: "detached", timeout: 12000 });
}

await step("turning text editing off restores read-only code and source views", async () => {
  await toggleTextEditing();
  // The read-only source view merged into Edit: the editor stays, read-only.
  await narrow.locator(".md-toolbar .lm-segmented__item", { hasText: "编辑" }).click();
  await until(async () => {
    const contenteditable = await narrow.locator(".md-source-editor .cm-content").getAttribute("contenteditable");
    if (contenteditable !== "false") throw new Error("Markdown editor is still editable: " + contenteditable);
    if ((await narrow.locator(".md-toolbar__readonly").count()) !== 1) throw new Error("no read-only badge");
  });
  if ((await narrow.locator('.md-toolbar button[aria-label="保存"]').count()) !== 0) {
    throw new Error("save button still shown in the read-only Markdown editor");
  }
  await shot(narrow, { path: ".screenshots/edit-source-readonly-980-ink.png" });
  // Scenes force default settings, so toggle the setting again on the code scene.
  await gotoApp(narrow, base + "/?scene=code&theme=ink&lang=zh");
  await waitCodeEditor(narrow);
  await toggleTextEditing();
  await until(async () => {
    const contenteditable = await narrow.locator(".cm-content").first().getAttribute("contenteditable");
    if (contenteditable !== "false") throw new Error("code viewer is still editable after disabling: " + contenteditable);
  });
  if ((await narrow.locator('.code-toolbar button[aria-label="保存"]').count()) !== 0) {
    throw new Error("save button still shown in the read-only viewer");
  }
  await shot(narrow, { path: ".screenshots/edit-readonly-980-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 9. Unsaved drafts survive a tab switch                             */
/* ------------------------------------------------------------------ */
await step("switching tabs keeps unsaved edits in the editor", async () => {
  await gotoApp(narrow, base + "/?scene=code&theme=ink&lang=zh");
  await waitCodeEditor(narrow);
  await narrow.locator(".cm-content").first().click();
  await narrow.keyboard.press("Control+End");
  await narrow.keyboard.insertText("// e2e-draft-switch");
  await narrow.locator(".tabbar__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});
  if ((await narrow.locator(".tabbar__dirty").count()) !== 1) throw new Error("draft edit not dirty");
  await narrow.keyboard.press("Meta+p");
  await narrow.locator(".quickopen-input").waitFor({ timeout: 5000 });
  await narrow.locator(".quickopen-input").fill("architecture");
  await narrow.locator(".quickopen-item").first().waitFor({ timeout: 6000 });
  await narrow.locator(".quickopen-input").press("Enter");
  await narrow.locator('.tabbar__tab[aria-selected="true"]', { hasText: "architecture" }).waitFor({ timeout: 6000 });
  await narrow.locator(".tabbar__tab", { hasText: "main.rs" }).click();
  await narrow.locator(".cm-content").first().waitFor({ timeout: 8000 });
  await until(async () => {
    const text = await narrow.locator(".cm-content").first().innerText();
    if (!text.includes("e2e-draft-switch")) throw new Error("unsaved code edit was lost on a tab switch");
  });
  if ((await narrow.locator(".tabbar__dirty").count()) !== 1) throw new Error("dirty state was lost on a tab switch");
  await shot(narrow, { path: ".screenshots/edit-draft-restored-980-ink.png" });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
