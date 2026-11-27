// JSON viewer tools (task-39) — browser mock coverage.
//
// Covers: JSON-only toolbar gating (.json/.jsonc vs yaml/rs), pretty-print with
// 2-space indent + trailing newline, undo/redo, dirty + save/reload, minify,
// strict vs JSONC validation, line:column error jump, the read-only tree view
// with expand/collapse/search/copy/kilobyte cap, read-only JSON, keyboard tree
// navigation, theme/i18n and the 980px minimum width.
//
// Run against the shared dev server: node tests/e2e/e2e-json-tools.mjs
import { baseUrl, clipboardPermissions, frames, getBrowser, quiet, revealCodeToolbar, shot, until, gotoApp } from "./harness.mjs";

const base = baseUrl;
const ATLAS = "/Users/demo/atlas";
const APP_JSON = ATLAS + "/config/app.json";
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  permissions: clipboardPermissions,
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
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

async function goto(query) {
  await gotoApp(page, base + "/?" + query);
  await page.locator(".cm-content").first().waitFor({ timeout: 15000 });
  await quiet(page, { idleMs: 150 });
}

async function openFile(query, name) {
  await page.keyboard.press("Meta+p");
  await page.locator(".quickopen-input").waitFor({ timeout: 6000 });
  await page.locator(".quickopen-input").fill(query);
  const item = page.locator(".quickopen-item", { hasText: name }).first();
  await item.waitFor({ timeout: 6000 });
  await item.click();
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: name }).first().waitFor({ timeout: 8000 });
  await page.locator(".cm-content").first().waitFor({ timeout: 8000 });
  // The editor, JSON toolbar and validation status settle together.
  await quiet(page, { idleMs: 150 });
}

// Copies the whole document; a sentinel tells the fresh copy from a stale one.
async function docText() {
  const sentinel = "e2e-clipboard-sentinel-" + Math.random();
  await page.evaluate((text) => navigator.clipboard.writeText(text), sentinel);
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.press("Meta+c");
  return until(async () => {
    const text = await page.evaluate(() => navigator.clipboard.readText());
    if (text === sentinel) throw new Error("copy did not reach the clipboard");
    return text;
  });
}

// Re-reads the document until check stops throwing.
async function docUntil(check) {
  return until(async () => {
    const text = await docText();
    check(text);
    return text;
  });
}

async function clipboardUntil(expected, label) {
  await until(async () => {
    const text = await page.evaluate(() => navigator.clipboard.readText());
    if (text !== expected) throw new Error(label + "=" + text);
  });
}

async function toggleTextEditing() {
  await page.keyboard.press("Meta+,");
  await page.locator(".settings-modal").waitFor({ timeout: 6000 });
  await page.locator(".settings-search__field input").fill("文本编辑");
  const toggle = page.locator(".settings-row", { hasText: "启用文本编辑" }).first().locator("button[role=switch]");
  const before = await toggle.getAttribute("aria-checked");
  await toggle.click();
  await until(async () => {
    if ((await toggle.getAttribute("aria-checked")) === before) throw new Error("switch did not flip");
  });
  await page.keyboard.press("Escape");
  await page.locator(".settings-modal").waitFor({ state: "detached", timeout: 5000 });
}

async function dirtyCount() {
  return page.locator(".tabbar__dirty").count();
}

/* ------------------------------------------------------------------ */
/* 1. Gating: JSON tools only for .json / .jsonc                      */
/* ------------------------------------------------------------------ */
await step("JSON toolbar is hidden for Rust and YAML files", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  if ((await page.locator(".code-json-group").count()) !== 0) {
    throw new Error("JSON toolbar rendered for main.rs");
  }
  await openFile("settings.yaml", "settings.yaml");
  if ((await page.locator(".code-json-group").count()) !== 0) {
    throw new Error("JSON toolbar rendered for YAML");
  }
});

await step("JSON files show format, minify, status and tree controls", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("app.json", "app.json");
  if ((await page.locator(".code-json-group").count()) !== 1) throw new Error("JSON toolbar missing");
  for (const label of ["格式化", "压缩", "树视图"]) {
    if ((await page.locator('.code-json-group button[aria-label="' + label + '"]').count()) !== 1) {
      throw new Error("missing JSON control: " + label);
    }
  }
  const status = await page.locator(".code-json-status").innerText();
  if (!status.includes("有效")) throw new Error("no valid badge: " + status);
  if ((await page.locator(".code-json-flavor").count()) !== 0) {
    throw new Error("strict .json should not show a JSONC flavour chip");
  }
  if ((await dirtyCount()) !== 0) throw new Error("JSON file opened dirty");
});

/* ------------------------------------------------------------------ */
/* 2. Format: 2-space indent + trailing newline, dirty, undo          */
/* ------------------------------------------------------------------ */
await step("Format pretty-prints with 2 spaces, keeps the trailing newline and marks the tab dirty", async () => {
  const before = await docText();
  if (before.includes('\n  "')) throw new Error("fixture is already pretty-printed");
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="格式化"]').click();
  const after = await docUntil((text) => {
    if (!text.includes('\n  "name": "Lume"')) throw new Error("format did not indent with 2 spaces");
  });
  if (!after.endsWith("\n")) throw new Error("format lost the trailing newline");
  if (!after.includes("你好，世界")) throw new Error("unicode content changed during format");
  if ((await dirtyCount()) !== 1) throw new Error("format did not mark the tab dirty");
  const status = await page.locator(".code-json-status").innerText();
  if (!status.includes("有效")) throw new Error("formatted JSON is not valid: " + status);
  await shot(page, { path: ".screenshots/json-tools-ink.png" });
});

await step("Undo restores the compact document and redo re-applies formatting", async () => {
  await page.keyboard.press("Meta+z");
  await docUntil((undone) => {
    if (undone.includes('\n  "name"')) throw new Error("undo did not revert the format transaction");
  });
  await page.keyboard.press("Meta+Shift+z");
  await docUntil((redone) => {
    if (!redone.includes('\n  "name": "Lume"')) throw new Error("redo did not restore the format");
  });
});

/* ------------------------------------------------------------------ */
/* 3. Save / reload, then minify                                      */
/* ------------------------------------------------------------------ */
await step("Cmd+S saves the formatted text and reloads it from disk", async () => {
  await page.keyboard.press("Meta+s");
  await until(async () => {
    if ((await dirtyCount()) !== 0) throw new Error("tab stayed dirty after save");
  });
  const saved = await page.locator(".code-save-state").innerText().catch(() => "");
  if (!saved.includes("已保存")) throw new Error("no saved status: " + saved);
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("app.json", "app.json");
  const reloaded = await docText();
  if (!reloaded.includes('\n  "name": "Lume"')) throw new Error("formatted text did not survive save + reload");
  if (!reloaded.endsWith("\n")) throw new Error("trailing newline lost after save");
  if ((await dirtyCount()) !== 0) throw new Error("reloaded tab is dirty");
});

await step("Minify compacts to one line, keeps the newline and saves", async () => {
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="压缩"]').click();
  const compact = await docUntil((text) => {
    if (text.includes('\n  "')) throw new Error("minify kept indentation");
  });
  if (!compact.startsWith('{"name":"Lume"')) throw new Error("minify output is not compact: " + compact.slice(0, 60));
  if (!compact.endsWith("\n")) throw new Error("minify dropped the trailing newline");
  if ((await dirtyCount()) !== 1) throw new Error("minify did not mark the tab dirty");
  await page.keyboard.press("Meta+s");
  await until(async () => {
    if ((await dirtyCount()) !== 0) throw new Error("minified text was not saved");
  });
});

/* ------------------------------------------------------------------ */
/* 4. Strict JSON invalid state + jump to line:column                 */
/* ------------------------------------------------------------------ */
await step("Invalid JSON shows line:column and the message", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("broken.json", "broken.json");
  const status = await page.locator(".code-json-status").innerText();
  const match = /(\d+)\D+(\d+)/.exec(status);
  if (!match) throw new Error("status has no line:column: " + status);
  const strip = page.locator(".code-json-error");
  await strip.waitFor({ timeout: 5000 });
  const stripText = await strip.innerText();
  if (!stripText.includes("第 6 行")) throw new Error("error strip has no line: " + stripText);
  if (!stripText.includes("Unexpected")) throw new Error("error strip has no message: " + stripText);
  await shot(page, { path: ".screenshots/json-invalid-ink.png" });
});

await step("Clicking the invalid status jumps to the error line and selects it", async () => {
  const status = await page.locator(".code-json-status").innerText();
  const match = /(\d+)\D+(\d+)/.exec(status);
  if (!match) throw new Error("status has no line:column: " + status);
  await revealCodeToolbar(page);
  await page.locator(".code-json-status").click();
  await until(async () => {
    const activeLine = await page.locator(".cm-activeLineGutter").first().innerText();
    if (activeLine.trim() !== match[1]) throw new Error("jumped to line " + activeLine + ", expected " + match[1]);
    if ((await page.locator(".code-line-anchor").count()) !== 1) throw new Error("no line anchor after the error jump");
  });
});

await step("Format and tree stay disabled while the JSON is invalid", async () => {
  if (!(await page.locator('button[aria-label="格式化"]').isDisabled())) throw new Error("format is enabled for invalid JSON");
  if (!(await page.locator('button[aria-label="压缩"]').isDisabled())) throw new Error("minify is enabled for invalid JSON");
  if (!(await page.locator('button[aria-label="树视图"]').isDisabled())) throw new Error("tree is enabled for invalid JSON");
  const title = await page.locator('button[aria-label="格式化"]').getAttribute("title");
  if (!title || !title.includes("修复")) throw new Error("no invalid hint title: " + title);
});

/* ------------------------------------------------------------------ */
/* 5. JSONC is lenient but labelled                                    */
/* ------------------------------------------------------------------ */
await step("JSONC accepts comments and trailing commas and is labelled JSONC", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("workspace.jsonc", "workspace.jsonc");
  const flavor = await page.locator(".code-json-flavor").innerText();
  if (flavor.trim() !== "JSONC") throw new Error("JSONC flavour chip missing: " + flavor);
  const status = await page.locator(".code-json-status").innerText();
  if (!status.includes("有效")) throw new Error("JSONC with comments/trailing commas is not valid: " + status);
  const title = await page.locator(".code-json-status").getAttribute("title");
  if (!title || !title.includes("JSONC")) throw new Error("JSONC status title missing: " + title);
  if ((await page.locator(".code-json-error").count()) !== 0) throw new Error("JSONC reported a parse error");
  const formatTitle = await page.locator('button[aria-label="格式化"]').getAttribute("title");
  if (formatTitle === null) throw new Error("format control has no hint for JSONC");
});

/* ------------------------------------------------------------------ */
/* 6. Tree view: render, expand/collapse, search, copy, cap           */
/* ------------------------------------------------------------------ */
await step("Tree view replaces the editor and keeps it mounted for scroll/undo", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("app.json", "app.json");
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="格式化"]').click();
  // Formatting turns the compact file into many lines; wait for them so the
  // scroller has room to scroll.
  await until(async () => {
    if ((await page.locator(".cm-content").first().locator(".cm-line").count()) < 10) throw new Error("format not applied");
  });
  await page.locator(".cm-scroller").first().evaluate((element) => {
    element.scrollTop = 180;
  });
  await frames(page);
  const before = await page.locator(".cm-scroller").first().evaluate((element) => element.scrollTop);
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="树视图"]').click();
  await until(async () => {
    if ((await page.locator(".code-json-tree").count()) !== 1) throw new Error("tree view did not render");
  });
  await frames(page);
  // Cached text viewers stay mounted in a hidden pool. Pick the editor that is
  // actually laid out (offsetParent) rather than every cached layer.
  const visibility = await page.evaluate(() => {
    const editor = Array.from(document.querySelectorAll(".code-editor")).find(
      (element) => element.offsetParent !== null,
    );
    return editor ? getComputedStyle(editor).visibility : "missing";
  });
  if (visibility !== "hidden") throw new Error("editor is not hidden behind the tree: " + visibility);
  if ((await page.locator(".code-json-node").count()) < 10) throw new Error("tree has too few rows");
  const expanded = await page.locator('button[aria-label="树视图"]').getAttribute("aria-pressed");
  if (expanded !== "true") throw new Error("tree toggle is not active");
  await shot(page, { path: ".screenshots/json-tree-ink.png" });
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="树视图"]').click();
  await page.locator(".code-json-tree").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await until(async () => {
    const after = await page.locator(".cm-scroller").first().evaluate((element) => element.scrollTop);
    if (Math.abs(after - before) > 2) throw new Error("editor scroll not preserved: " + before + " -> " + after);
  });
  // Closing the tree hands focus back to the editor a moment later; undo
  // only reaches CodeMirror once it has focus.
  await until(async () => {
    const focused = await page.evaluate(() => Boolean(document.activeElement?.closest(".cm-editor")));
    if (!focused) throw new Error("editor not focused");
  }, { timeout: 2000 }).catch(() => {});
  await quiet(page, { idleMs: 150 });
  await page.keyboard.press("Meta+z");
  await docUntil((undone) => {
    if (undone.includes('\n  "name"')) throw new Error("undo history was lost after the tree round-trip");
  });
});

await step("Long JSON opens collapsed and search auto-expands matches", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("inventory.json", "inventory.json");
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="树视图"]').click();
  await page.locator(".code-json-node").first().waitFor({ timeout: 6000 });
  await frames(page);
  const defaultRows = await page.locator(".code-json-node").count();
  if (defaultRows > 12) throw new Error("long JSON is not collapsed by default: " + defaultRows);
  await page.locator(".code-json-tree__search input").fill("LM-0007");
  const hit = page.locator('[data-path="$.items[6].sku"]');
  await hit.waitFor({ timeout: 5000 });
  const paths = await page.locator(".code-json-node").evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-path")),
  );
  if (!paths.includes("$.items") || !paths.includes("$.items[6]")) {
    throw new Error("search did not force-expand the ancestor chain: " + JSON.stringify(paths));
  }
  const matches = await page.locator(".code-json-tree__hits").innerText();
  if (!matches.includes("1")) throw new Error("match counter missing: " + matches);
  await shot(page, { path: ".screenshots/json-tree-search-ink.png" });
});

await step("Copy path and copy value work from tree rows", async () => {
  const row = page.locator('[data-path="$.items[6].sku"]');
  await row.hover();
  await row.locator('button[aria-label="复制路径"]').click();
  await clipboardUntil("$.items[6].sku", "copied path");
  await row.hover();
  await row.locator('button[aria-label="复制值"]').click();
  await clipboardUntil('"LM-0007"', "copied value");
});

await step("Expand all caps visible rows with a notice, collapse all resets", async () => {
  await page.locator(".code-json-tree__search input").fill("");
  await quiet(page, { idleMs: 150 });
  const tree = page.locator(".code-json-tree");
  await tree.locator('button[aria-label="全部展开"]').click();
  await until(async () => {
    const rows = await page.locator(".code-json-node").count();
    if (rows !== 2000) throw new Error("visible row cap is not 2000: " + rows);
  }, { timeout: 8000 });
  const notice = await page.locator(".code-json-tree__cap").innerText();
  if (!notice.includes("2000")) throw new Error("cap notice missing the cap: " + notice);
  await shot(page, { path: ".screenshots/json-tree-cap-ink.png" });
  await tree.locator('button[aria-label="全部折叠"]').click();
  await until(async () => {
    const collapsed = await page.locator(".code-json-node").count();
    if (collapsed !== 1) throw new Error("collapse all left " + collapsed + " rows");
  });
});

await step("Tree rows are keyboard navigable", async () => {
  // Reset expansion deterministically, then expand the root and walk its children.
  await page.locator(".code-json-node").first().focus();
  const root = page.locator(".code-json-node").first();
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    if ((await root.getAttribute("aria-expanded")) === "true") throw new Error("root did not collapse");
  });
  await page.keyboard.press("ArrowRight");
  await until(async () => {
    if ((await root.getAttribute("aria-expanded")) !== "true") throw new Error("root did not expand");
  });
  await frames(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-path"));
  if (focused !== "$.count") throw new Error("ArrowDown focus=" + focused);
  await page.keyboard.press("ArrowLeft");
  const back = await page.evaluate(() => document.activeElement?.getAttribute("data-path"));
  if (back !== "$") throw new Error("ArrowLeft did not reach the parent: " + back);
});

/* ------------------------------------------------------------------ */
/* 7. Read-only JSON still validates and shows the tree               */
/* ------------------------------------------------------------------ */
await step("Read-only JSON disables format/minify but keeps validation and tree", async () => {
  await goto("scene=code&theme=ink&lang=zh");
  await openFile("app.json", "app.json");
  await toggleTextEditing();
  await until(async () => {
    if (!(await page.locator('button[aria-label="格式化"]').isDisabled())) throw new Error("format is enabled in read-only JSON");
  });
  if (!(await page.locator('button[aria-label="压缩"]').isDisabled())) throw new Error("minify is enabled in read-only JSON");
  const formatTitle = await page.locator('button[aria-label="格式化"]').getAttribute("title");
  if (!formatTitle || !formatTitle.includes("只读")) throw new Error("read-only hint missing: " + formatTitle);
  const status = await page.locator(".code-json-status").innerText();
  if (!status.includes("有效")) throw new Error("read-only JSON is not validated: " + status);
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="树视图"]').click();
  await until(async () => {
    if ((await page.locator(".code-json-node").count()) < 10) throw new Error("read-only tree did not render");
  });
  await shot(page, { path: ".screenshots/json-readonly-ink.png" });
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="树视图"]').click();
  await page.locator(".code-json-tree").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await toggleTextEditing();
});

/* ------------------------------------------------------------------ */
/* 8. Linen theme / English labels at 1440                            */
/* ------------------------------------------------------------------ */
await step("Linen theme and English labels render at 1440", async () => {
  await gotoApp(page, base + "/?scene=code&theme=linen&lang=en");
  await page.locator(".cm-content").first().waitFor({ timeout: 15000 });
  await quiet(page, { idleMs: 150 });
  await openFile("app.json", "app.json");
  for (const label of ["Format", "Minify", "Tree view"]) {
    if ((await page.locator('.code-json-group button[aria-label="' + label + '"]').count()) !== 1) {
      throw new Error("English JSON control missing: " + label);
    }
  }
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "linen") throw new Error("theme=" + theme);
  await shot(page, { path: ".screenshots/json-tools-linen.png" });
  await revealCodeToolbar(page);
  await page.locator('button[aria-label="Tree view"]').click();
  await page.locator(".code-json-node").first().waitFor({ timeout: 6000 });
  await shot(page, { path: ".screenshots/json-tree-linen.png" });
});

/* ------------------------------------------------------------------ */
/* 9. 980px minimum width                                             */
/* ------------------------------------------------------------------ */
await step("No shell overflow at 980px and the tree stays usable", async () => {
  await page.setViewportSize({ width: 980, height: 760 });
  await until(async () => {
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    if (overflow > 2) throw new Error("horizontal overflow at 980px: " + overflow);
  });
  await frames(page);
  const rows = await page.locator(".code-json-node").count();
  if (rows < 10) throw new Error("tree rows disappeared at 980px");
  const toolbar = await page.locator(".code-json-group").boundingBox();
  if (!toolbar || toolbar.x < 0 || toolbar.x + toolbar.width > 980) {
    throw new Error("JSON toolbar is clipped at 980px: " + JSON.stringify(toolbar));
  }
  await shot(page, { path: ".screenshots/json-tree-980.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
