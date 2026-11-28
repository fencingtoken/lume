// File operations (task-35) — browser mock coverage.
//
// Covers the explorer "+" menu, context-menu New File/Folder, rename with tab
// remap, move, duplicate/invalid inline errors, delete-to-Trash confirmation
// that closes the tab, stand-alone file mode without the menu, and ink/paper
// screenshots of the dialogs.
//
// Run with the shared dev server: node scripts/e2e-fileops.mjs
import { baseUrl, getBrowser, quiet, shot, gotoApp, resetApp, until } from "./harness.mjs";

const base = baseUrl;
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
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
    await shot(page, { path: ".screenshots/fileops-fail.png" }).catch(() => undefined);
  }
}

async function goto(path) {
  await gotoApp(page, base + path);
}

async function resetOverlay() {
  await resetApp(page, base + "/?scene=docs&theme=ink&lang=zh", () => sessionStorage.clear());
  await page.locator("[data-rel]").first().waitFor();
}

const row = (rel) => page.locator('[data-rel="' + rel + '"]').first();
const dialog = () => page.locator(".lm-modal.explorer-dialog");
const toast = () => page.locator(".explorer-toast--fileop");

async function openContextMenu(rel) {
  await row(rel).click({ button: "right" });
  await page.locator(".lm-menu").waitFor();
}

const menuItem = (label) => page.getByRole("menuitem", { name: label, exact: true });

async function chooseMenu(label) {
  await menuItem(label).click();
  await dialog().waitFor();
}

async function openNewMenu() {
  await page.locator('.explorer-actions button[aria-label="新建文件或文件夹"]').click();
  await page.locator(".lm-menu").waitFor();
}

async function submitPrompt(value) {
  const input = dialog().locator("input").first();
  await input.fill(value);
  await page.keyboard.press("Enter");
}

async function dialogClosed() {
  await dialog().waitFor({ state: "detached", timeout: 5000 });
}

async function tabLabels() {
  return page.locator(".tabbar__label").allInnerTexts();
}

async function tabCount() {
  return page.locator(".tabbar__tab").count();
}

/* ------------------------------------------------------------------ */
/* 0. Reset + baseline                                                */
/* ------------------------------------------------------------------ */
await resetOverlay();

await step("header + menu offers New File and New Folder", async () => {
  await openNewMenu();
  const labels = await page.locator(".lm-menu__label").allInnerTexts();
  if (!labels.includes("新建文件") || !labels.includes("新建文件夹")) {
    throw new Error("menu items missing: " + labels.join(", "));
  }
  await shot(page, { path: ".screenshots/fileops-newmenu-ink.png" });
  await page.keyboard.press("Escape");
});

/* ------------------------------------------------------------------ */
/* 1. Create a file and a folder at the workspace root                */
/* ------------------------------------------------------------------ */
await step("New file creates an empty file, toast and opens a tab", async () => {
  await openNewMenu();
  await menuItem("新建文件").click();
  await dialog().waitFor();
  await shot(page, { path: ".screenshots/fileops-prompt-ink.png" });
  await submitPrompt("e2e-created.md");
  await dialogClosed();
  await row("e2e-created.md").waitFor();
  const message = await toast().innerText();
  if (!message.includes("已创建")) throw new Error("missing created toast: " + message);
  const labels = await tabLabels();
  if (!labels.some((label) => label.includes("e2e-created.md"))) {
    throw new Error("created file was not opened: " + labels.join(", "));
  }
});

await step("a new empty code file opens straight into an editable editor", async () => {
  await openNewMenu();
  await menuItem("新建文件").click();
  await dialog().waitFor();
  await submitPrompt("e2e-empty.ts");
  await dialogClosed();
  await row("e2e-empty.ts").waitFor();
  // Not the read-only "empty file" state: the editor is mounted and accepts text.
  const content = page.locator(".code-editor .cm-content");
  await content.waitFor({ state: "visible" });
  if ((await page.locator(".code-state").count()) !== 0) throw new Error("empty file still shows the empty state");
  if ((await content.getAttribute("contenteditable")) !== "true") throw new Error("empty file editor is read-only");
  await content.click();
  await page.keyboard.type("export {};");
  await until(async () => (await content.innerText()).includes("export {};"));
  await page.locator(".tabbar__dirty").first().waitFor();
  // Save so later steps do not meet an unsaved tab.
  await page.keyboard.press("Meta+s");
  await page.locator(".tabbar__dirty").first().waitFor({ state: "detached" });
});

await step("New folder creates a folder row", async () => {
  await openNewMenu();
  await menuItem("新建文件夹").click();
  await dialog().waitFor();
  await submitPrompt("e2e-folder");
  await dialogClosed();
  await row("e2e-folder").waitFor();
  const label = await row("e2e-folder").getAttribute("aria-expanded");
  if (label !== "false") throw new Error("folder row was not collapsed: " + label);
});

await step("context menu creates a file inside a folder and expands it", async () => {
  await openContextMenu("e2e-folder");
  const labels = await page.locator(".lm-menu__label").allInnerTexts();
  for (const expected of ["新建文件", "新建文件夹", "重命名…", "移动…", "移到废纸篓"]) {
    if (!labels.includes(expected)) throw new Error("missing context item " + expected + ": " + labels.join(", "));
  }
  await menuItem("新建文件").click();
  await dialog().waitFor();
  const description = await dialog().locator(".lm-modal__subtitle").innerText();
  if (!description.includes("e2e-folder")) throw new Error("dialog lost the parent folder: " + description);
  await submitPrompt("nested.md");
  await dialogClosed();
  await row("e2e-folder/nested.md").waitFor();
});

/* ------------------------------------------------------------------ */
/* 2. Validation                                                      */
/* ------------------------------------------------------------------ */
await step("duplicate names are rejected inline and the dialog stays open", async () => {
  await openNewMenu();
  await menuItem("新建文件").click();
  await dialog().waitFor();
  await submitPrompt("README.md");
  const error = dialog().locator(".explorer-dialog__error");
  await error.waitFor();
  const text = await error.innerText();
  if (!text.includes("已存在")) throw new Error("wrong duplicate message: " + text);
  if ((await dialog().count()) !== 1) throw new Error("dialog closed on a rejected create");
  await shot(page, { path: ".screenshots/fileops-dup-ink.png" });
  await page.keyboard.press("Escape");
  await dialogClosed();
});

await step("invalid names are rejected before the IPC call", async () => {
  await openNewMenu();
  await menuItem("新建文件").click();
  await dialog().waitFor();
  await submitPrompt("bad/name.md");
  const text = await dialog().locator(".explorer-dialog__error").innerText();
  if (!text.includes("名称")) throw new Error("wrong invalid-name message: " + text);
  await page.keyboard.press("Escape");
  await dialogClosed();
});

await step("moving into a missing folder shows an inline error", async () => {
  await openContextMenu("e2e-created.md");
  await menuItem("移动…").click();
  await dialog().waitFor();
  await submitPrompt("no-such-folder");
  const error = dialog().locator(".explorer-dialog__error");
  await error.waitFor();
  const text = await error.innerText();
  if (!text.includes("目标文件夹不存在")) throw new Error("wrong move error: " + text);
  await page.keyboard.press("Escape");
  await dialogClosed();
});

/* ------------------------------------------------------------------ */
/* 3. Rename an open file: tab path, title and selection follow       */
/* ------------------------------------------------------------------ */
await step("renaming an open file remaps its tab", async () => {
  const before = await tabCount();
  await openContextMenu("README.md");
  await menuItem("重命名…").click();
  await dialog().waitFor();
  const value = await dialog().locator("input").first().inputValue();
  if (value !== "README.md") throw new Error("rename was not prefilled: " + value);
  await shot(page, { path: ".screenshots/fileops-rename-ink.png" });
  await submitPrompt("INDEX.md");
  await dialogClosed();
  await row("INDEX.md").waitFor();
  if ((await row("README.md").count()) !== 0) throw new Error("old row survived the rename");
  const labels = await tabLabels();
  if (labels.some((label) => label === "README.md")) throw new Error("tab title was not remapped: " + labels.join(", "));
  if (!labels.includes("INDEX.md")) throw new Error("renamed tab is missing: " + labels.join(", "));
  if ((await tabCount()) !== before) throw new Error("rename changed the tab count");
  await page.locator(".tabbar__tab", { hasText: "INDEX.md" }).first().click();
  await page.locator(".md-viewer, .code-root").first().waitFor({ timeout: 10000 });
  await page.waitForFunction(
    () => {
      const viewer = document.querySelector(".md-viewer, .code-root");
      return Boolean(viewer && (viewer.textContent ?? "").includes("Lume"));
    },
    undefined,
    { timeout: 10000 },
  );
});

/* ------------------------------------------------------------------ */
/* 4. Move: same tab follows the file, no duplicate opens             */
/* ------------------------------------------------------------------ */
await step("moving an open file updates the tab target without duplicating it", async () => {
  const before = await tabCount();
  await openContextMenu("INDEX.md");
  await menuItem("移动…").click();
  await dialog().waitFor();
  await submitPrompt("docs");
  await dialogClosed();
  await row("docs/INDEX.md").waitFor();
  if ((await row("INDEX.md").count()) !== 0) throw new Error("file row stayed at the old location");
  // Clicking the moved row must reuse the existing tab (target path was remapped).
  await row("docs/INDEX.md").click();
  // Absence check: give a duplicate tab time to appear.
  await page.waitForTimeout(400);
  const after = await tabCount();
  if (after !== before) throw new Error("move opened a duplicate tab: " + before + " -> " + after);
  if (!(await tabLabels()).includes("INDEX.md")) throw new Error("moved tab lost its title");
});

await step("folder move rewrites nested expanded paths", async () => {
  await openContextMenu("e2e-folder");
  await menuItem("移动…").click();
  await dialog().waitFor();
  await submitPrompt("docs");
  await dialogClosed();
  await row("docs/e2e-folder/nested.md").waitFor();
  if ((await row("e2e-folder/nested.md").count()) !== 0) throw new Error("nested row stayed at the old path");
});

/* ------------------------------------------------------------------ */
/* 5. Delete to Trash closes the tab                                  */
/* ------------------------------------------------------------------ */
await step("delete-to-Trash confirms, names the item and closes its tab", async () => {
  // Open the created file so the delete has a tab to close.
  await row("e2e-created.md").click();
  await quiet(page, { idleMs: 150 });
  await openContextMenu("e2e-created.md");
  await menuItem("移到废纸篓").click();
  await dialog().waitFor();
  const title = await dialog().locator(".lm-modal__title").innerText();
  const body = await dialog().locator(".explorer-dialog__desc").innerText();
  if (!title.includes("e2e-created.md")) throw new Error("confirm dialog does not name the item: " + title);
  if (!body.includes("废纸篓")) throw new Error("confirm dialog does not mention the Trash: " + body);
  await shot(page, { path: ".screenshots/fileops-confirm-ink.png" });
  await dialog().locator("button", { hasText: "移到废纸篓" }).click();
  await dialogClosed();
  await row("e2e-created.md").waitFor({ state: "detached" });
  const labels = await tabLabels();
  if (labels.some((label) => label.includes("e2e-created.md"))) {
    throw new Error("tab for the trashed file stayed open: " + labels.join(", "));
  }
  const message = await toast().innerText();
  if (!message.includes("废纸篓")) throw new Error("missing trash toast: " + message);
});

await step("deleting a folder removes its whole subtree", async () => {
  await openContextMenu("docs/e2e-folder");
  await menuItem("移到废纸篓").click();
  await dialog().waitFor();
  await dialog().locator("button", { hasText: "移到废纸篓" }).click();
  await dialogClosed();
  await row("docs/e2e-folder").waitFor({ state: "detached" });
  if ((await page.locator('[data-rel^="docs/e2e-folder/"]').count()) !== 0) {
    throw new Error("folder children survived the trash");
  }
});

/* ------------------------------------------------------------------ */
/* 6. Paper theme + keyboard                                                  */
/* ------------------------------------------------------------------ */
await step("dialogs render in the paper theme and Escape cancels", async () => {
  await goto("/?scene=docs&theme=paper&lang=en");
  await page.locator("[data-rel]").first().waitFor();
  await page.locator('.explorer-actions button[aria-label="New file or folder"]').click();
  await menuItem("New file").click();
  await dialog().waitFor();
  await shot(page, { path: ".screenshots/fileops-prompt-paper.png" });
  await page.keyboard.press("Escape");
  await dialogClosed();
  const labels = await page.locator(".lm-menu__label").allInnerTexts();
  if (labels.length !== 0) throw new Error("menu did not close");
});

await step("standalone file mode hides the create menu", async () => {
  await goto("/?scene=welcome&theme=ink&lang=zh");
  await page.keyboard.press("Meta+k");
  await page.locator(".palette, .cmdpalette, [role='dialog']").first().waitFor().catch(() => undefined);
  const openFile = page.locator("button", { hasText: "打开文件…" }).first();
  if ((await openFile.count()) > 0) {
    await openFile.click();
    await quiet(page, { idleMs: 250 });
    if ((await page.locator(".explorer-filecard").count()) === 1) {
      if ((await page.locator('.explorer-actions button[aria-label="新建文件或文件夹"]').count()) !== 0) {
        throw new Error("standalone file mode still shows the create menu");
      }
    }
  }
});

/* ------------------------------------------------------------------ */
/* Report                                                            */
/* ------------------------------------------------------------------ */
const failed = results.filter((result) => !result.ok);
const consoleErrors = errors.filter(
  (message) => !message.includes("favicon") && !message.includes("ResizeObserver"),
);
console.log("\n" + results.length + " checks, " + failed.length + " failed");
if (consoleErrors.length > 0) {
  console.log("Console errors:");
  for (const message of consoleErrors) console.log("  " + message);
}
await browser.close();
if (failed.length > 0 || consoleErrors.length > 0) process.exit(1);