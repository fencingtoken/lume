// Explorer copy / cut / paste / duplicate (task-41) — browser mock coverage.
//
// Covers context-menu clipboard actions (file, folder, tree background),
// conflict naming ("name copy", "name copy 2"), recursive folder copies,
// cut + paste with open-tab remap, Duplicate, the multi-root root-header
// "Paste here" (cross-root copy/cut), keyboard Cmd+C/X/V on the focused tree
// (and that inputs keep their native clipboard), self-descendant rejection,
// and ink/linen screenshots.
//
// Run with the shared dev server: node tests/e2e/e2e-file-clipboard.mjs
import { appStore, baseUrl, frames, getBrowser, quiet, shot, until, gotoApp, resetApp } from "./harness.mjs";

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
// A file-op toast lives 2.4 s and is set before the tree refresh that the
// script waits for; on a loaded machine that refresh can outlast the toast.
// Record every text a toast shows, so checks read history instead of racing
// the dismiss timer.
await context.addInitScript(() => {
  const seen = new WeakMap();
  window.__fileToasts = [];
  new MutationObserver(() => {
    for (const node of document.querySelectorAll(".explorer-toast--fileop")) {
      const text = (node.classList.contains("is-error") ? "error: " : "") + (node.textContent ?? "");
      if (seen.get(node) === text) continue;
      seen.set(node, text);
      window.__fileToasts.push(text);
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class"] });
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
    await shot(page, { path: ".screenshots/file-clipboard-fail.png" }).catch(() => undefined);
  }
}

async function goto(path) {
  await gotoApp(page, base + path);
}

async function resetOverlay(path = "/?scene=docs&theme=ink&lang=zh") {
  await resetApp(page, base + path, () => {
    sessionStorage.clear();
    localStorage.removeItem("lume.mock.state.v1");
  });
  await page.locator("[data-rel]").first().waitFor();
}

const row = (rel) => page.locator('[data-rel="' + rel + '"]').first();
const tree = () => page.locator(".explorer-tree");
const toast = () => page.locator(".explorer-toast--fileop");
const errorToast = () => page.locator(".explorer-toast--fileop.is-error");
const menu = () => page.locator(".lm-menu");

function escapeRegExp(value) {
  return value.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

/** Menu rows are buttons whose label span is exactly the label (a shortcut may follow). */
const menuItem = (label) =>
  page
    .locator(".lm-menu__label")
    .filter({ hasText: new RegExp("^" + escapeRegExp(label) + "$") })
    .first()
    .locator("xpath=..");

async function menuLabels() {
  return page.locator(".lm-menu__label").allInnerTexts();
}

async function openContextMenu(rel) {
  await row(rel).click({ button: "right" });
  await menu().waitFor();
}

/** Right-click the empty strip at the right edge of the tree (background menu). */
async function openBackgroundMenu() {
  const box = await tree().boundingBox();
  if (!box) throw new Error("tree is not visible");
  // Rows span the full width now (the tree has an overlay scrollbar), so the
  // background menu comes from the empty strip under the last row: scroll to
  // the end first, then right-click inside that strip.
  const point = await tree().evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    const rect = element.getBoundingClientRect();
    for (let dy = 4; dy < 24; dy += 2) {
      const x = 24;
      const y = rect.height - dy;
      const hit = document.elementFromPoint(rect.left + x, rect.top + y);
      if (hit && element.contains(hit) && !hit.closest(".explorer-row")) return { x, y };
    }
    return null;
  });
  if (!point) throw new Error("tree has no empty strip to right-click");
  await tree().click({ button: "right", position: point });
  await menu().waitFor();
}

async function chooseMenuItem(label) {
  await menuItem(label).click();
  await menu().waitFor({ state: "detached" });
}

async function tabIds() {
  return page.locator("[data-tab-id]").evaluateAll((els) =>
    els.map((element) => element.getAttribute("data-tab-id")),
  );
}

async function tabCount() {
  return page.locator(".tabbar__tab").count();
}

// Clears the previous file-op toast instead of waiting out its 2.4 s / 4.2 s
// dismiss timer; checks read the recorded toast history, not the live node.
async function waitForNoToast() {
  await appStore(page, "s.dismissFileOpNotice()");
  await toast().waitFor({ state: "detached", timeout: 6000 });
  // The previous step's tree refresh may still be landing; start the next
  // step on a settled tree, as the 2.4 s toast wait used to guarantee.
  await quiet(page, { idleMs: 150 });
}

/** Forget the toasts shown so far; call it before the action under test. */
async function clearToasts() {
  await page.evaluate(() => (window.__fileToasts = []));
}

/** Waits until a toast containing text has been shown since clearToasts. */
async function toastShown(text, message) {
  await until(async () => {
    const shown = await page.evaluate(() => window.__fileToasts);
    if (!shown.some((item) => item.includes(text))) throw new Error(message + ": " + JSON.stringify(shown));
  });
}

async function noToastShown(message) {
  const shown = await page.evaluate(() => window.__fileToasts);
  if (shown.length) throw new Error(message + ": " + JSON.stringify(shown));
}

/* ------------------------------------------------------------------ */
/* A. Context menu, copy/paste, conflict naming, folders              */
/* ------------------------------------------------------------------ */
await resetOverlay();

await step("file and folder menus list Copy / Cut / Paste / Duplicate", async () => {
  await openContextMenu("README.md");
  const labels = await menuLabels();
  for (const expected of ["复制", "剪切", "创建副本", "重命名…", "移到废纸篓"]) {
    if (!labels.includes(expected)) throw new Error("missing file menu item " + expected + ": " + labels.join(", "));
  }
  if ((await menuItem("粘贴到「atlas」").count()) !== 1) {
    throw new Error("file paste item missing: " + labels.join(", "));
  }
  if (!(await menuItem("粘贴到「atlas」").isDisabled())) {
    throw new Error("paste is enabled without a clipboard");
  }
  await page.keyboard.press("Escape");
  await menu().waitFor({ state: "detached" });

  await openContextMenu("docs");
  const folderLabels = await menuLabels();
  for (const expected of ["新建文件", "新建文件夹", "复制", "剪切", "粘贴", "创建副本"]) {
    if (!folderLabels.includes(expected)) throw new Error("missing folder menu item " + expected + ": " + folderLabels.join(", "));
  }
  if (!(await menuItem("粘贴").isDisabled())) throw new Error("folder paste is enabled without a clipboard");
  await page.keyboard.press("Escape");
});

await step("copy + paste into a folder keeps the name when free", async () => {
  const before = await tabCount();
  await clearToasts();
  await openContextMenu("CHANGELOG.md");
  await chooseMenuItem("复制");
  await toastShown("已复制", "missing copy toast");
  await clearToasts();
  await openContextMenu("docs");
  await chooseMenuItem("粘贴");
  await row("docs/CHANGELOG.md").waitFor();
  if ((await row("CHANGELOG.md").count()) !== 1) throw new Error("copy removed the source");
  await toastShown("已粘贴", "missing paste toast");
  if ((await tabCount()) !== before) throw new Error("paste opened a tab");
  await shot(page, { path: ".screenshots/file-clipboard-menu-ink.png" });
});

await step("conflicting paste names become copy 2, 3 with the extension kept", async () => {
  await waitForNoToast();
  await openContextMenu("README.md");
  await chooseMenuItem("复制");
  await openBackgroundMenu();
  const labels = await menuLabels();
  if (!labels.includes("粘贴到此处")) throw new Error("background menu has no Paste here: " + labels.join(", "));
  await chooseMenuItem("粘贴到此处");
  await row("README 副本.md").waitFor();
  await clearToasts();
  await openBackgroundMenu();
  await chooseMenuItem("粘贴到此处");
  await row("README 副本 2.md").waitFor();
  if ((await row("README.md").count()) !== 1) throw new Error("the original README is gone");
  await toastShown("README 副本 2.md", "paste toast names the wrong file");
});

await step("copying a folder is recursive and leaves the source intact", async () => {
  await waitForNoToast();
  await openContextMenu("docs");
  await chooseMenuItem("复制");
  await openContextMenu("assets");
  await chooseMenuItem("粘贴");
  await row("assets/docs").waitFor();
  if ((await row("assets/docs").getAttribute("aria-expanded")) !== "false") throw new Error("copied folder should start collapsed");
  await row("assets/docs").click();
  await row("assets/docs/architecture.md").waitFor();
  // The source folder is untouched.
  await row("docs/architecture.md").waitFor();
});

/* ------------------------------------------------------------------ */
/* B. Cut + paste remaps the open tab                                  */
/* ------------------------------------------------------------------ */
await step("cut + paste moves a file and remaps its open tab", async () => {
  await waitForNoToast();
  // The earlier Copy steps put file URLs on the (mock) system pasteboard, and
  // a folder menu offers Paste for those once its async pasteboard read lands,
  // which a loaded machine reaches before the check below. Put plain text
  // there, as if another app copied, so that check is about Lume's own
  // clipboard only.
  await page.evaluate(() => {
    const board = window.__lumeMockPasteboard;
    if (!board) return;
    board.changeCount += 1;
    board.files = [];
    board.image = false;
    board.text = "copied elsewhere";
  });
  await row("src/main.rs").click();
  await until(async () => {
    if (!(await tabIds()).includes("file:/Users/demo/atlas/src/main.rs")) throw new Error("file tab did not open");
  }).catch(() => {});
  const before = await tabIds();
  if (!before.includes("file:/Users/demo/atlas/src/main.rs")) {
    throw new Error("file tab did not open: " + before.join(", "));
  }
  await openContextMenu("src/main.rs");
  await chooseMenuItem("剪切");
  await openContextMenu("docs");
  await chooseMenuItem("粘贴");
  await row("docs/main.rs").waitFor();
  await row("src/main.rs").waitFor({ state: "detached" });
  const after = await tabIds();
  if (!after.includes("file:/Users/demo/atlas/docs/main.rs")) {
    throw new Error("tab was not remapped after the cut: " + after.join(", "));
  }
  if (after.includes("file:/Users/demo/atlas/src/main.rs")) {
    throw new Error("stale tab path survived the move: " + after.join(", "));
  }
  // The tree and the tab follow the move inside renamePath; the cut
  // clipboard is cleared after it returns, and the menu reads it when it opens.
  await until(async () => {
    const left = await appStore(page, "return JSON.stringify({ clipboard: s.clipboard, notice: s.fileOpNotice })");
    if (!left.startsWith('{"clipboard":null')) throw new Error("cut clipboard was not cleared: " + left);
  });
  await openContextMenu("docs");
  if (!(await menuItem("粘贴").isDisabled())) throw new Error("the folder menu still offers Paste after the cut was pasted");
  await page.keyboard.press("Escape");
});

/* ------------------------------------------------------------------ */
/* C. Duplicate                                                        */
/* ------------------------------------------------------------------ */
await step("duplicate creates a copy beside a file and a folder", async () => {
  await waitForNoToast();
  await row("patches").click();
  await row("patches/fix-session.patch").waitFor();
  await openContextMenu("patches/fix-session.patch");
  await chooseMenuItem("创建副本");
  await row("patches/fix-session 副本.patch").waitFor();
  if ((await row("patches/fix-session.patch").count()) !== 1) throw new Error("duplicate removed the original");
  await openContextMenu("src");
  await chooseMenuItem("创建副本");
  await row("src 副本").waitFor();
  await row("src 副本").click();
  // main.rs was moved out of src by the cut/paste step, so check another child.
  await row("src 副本/app").waitFor();
});

/* ------------------------------------------------------------------ */
/* D. Keyboard while the tree is focused                               */
/* ------------------------------------------------------------------ */
await step("Cmd+C and Cmd+V copy the focused row into the focused folder", async () => {
  await waitForNoToast();
  await row("CHANGELOG.md").click();
  await clearToasts();
  await page.keyboard.press("Meta+c");
  await toastShown("已复制", "Cmd+C did not copy the focused row");
  await row("docs").click();
  await clearToasts();
  await page.keyboard.press("Meta+v");
  await toastShown("已粘贴", "Cmd+V did not paste");
  await row("docs/CHANGELOG.md").waitFor();
});

await step("Cmd+X and Cmd+V move the focused row", async () => {
  await waitForNoToast();
  await row("docs/CHANGELOG.md").click();
  await clearToasts();
  await page.keyboard.press("Meta+x");
  await toastShown("已剪切", "Cmd+X did not cut the focused row");
  await row("assets").click();
  await page.keyboard.press("Meta+v");
  await row("assets/CHANGELOG.md").waitFor();
  await row("docs/CHANGELOG.md").waitFor({ state: "detached" });
});

await step("inputs and the editor keep their native clipboard", async () => {
  await waitForNoToast();
  await page.locator('.explorer-actions button[aria-label="筛选文件"]').click();
  const input = page.locator(".explorer-filterbar input").first();
  await input.waitFor();
  await input.fill("read");
  await clearToasts();
  await page.keyboard.press("Meta+c");
  // Absence check: give a wrongly handled copy time to raise its toast.
  await page.waitForTimeout(450);
  await noToastShown("the filter input stole Cmd+C");
  await input.fill("");
  await page.locator('.explorer-actions button[aria-label="筛选文件"]').click();
  // The code viewer owns the keyboard once its editor surface has focus.
  await row("docs/main.rs").click();
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "main.rs" }).first().waitFor({ timeout: 6000 }).catch(() => {});
  const editor = page.locator(".cm-content").first();
  await editor.waitFor();
  await quiet(page, { idleMs: 150 });
  await editor.click();
  await frames(page);
  await clearToasts();
  await page.keyboard.press("Meta+c");
  // Absence check: give a wrongly handled copy time to raise its toast.
  await page.waitForTimeout(450);
  await noToastShown("the code editor stole Cmd+C");
});

/* ------------------------------------------------------------------ */
/* E. Errors                                                           */
/* ------------------------------------------------------------------ */
await step("copying a folder into itself is refused, clipboard is kept", async () => {
  await waitForNoToast();
  await openContextMenu("docs");
  await chooseMenuItem("复制");
  await openContextMenu("docs/guide");
  await clearToasts();
  await chooseMenuItem("粘贴");
  await toastShown("error: ", "no error toast for a self-descendant paste");
  const message = (await page.evaluate(() => window.__fileToasts)).find((item) => item.startsWith("error: "));
  if (!message.includes("自身")) throw new Error("wrong self-descendant message: " + message);
  await shot(page, { path: ".screenshots/file-clipboard-error.png" });
  if ((await row("docs/guide/docs").count()) !== 0) throw new Error("a self-descendant copy was created");
  await waitForNoToast();
  await openBackgroundMenu();
  await chooseMenuItem("粘贴到此处");
  await row("docs 副本").waitFor();
});

/* ------------------------------------------------------------------ */
/* F. Linen theme + English labels                                     */
/* ------------------------------------------------------------------ */
await resetOverlay("/?scene=docs&theme=linen&lang=en");

await step("clipboard menu renders in linen with English labels", async () => {
  await openContextMenu("docs");
  const labels = await menuLabels();
  for (const expected of ["New file", "Copy", "Cut", "Paste", "Duplicate", "Rename…"]) {
    if (!labels.includes(expected)) throw new Error("missing English item " + expected + ": " + labels.join(", "));
  }
  await shot(page, { path: ".screenshots/file-clipboard-linen.png" });
  await chooseMenuItem("Copy");
  await openContextMenu("assets");
  await chooseMenuItem("Paste");
  await row("assets/docs").waitFor();
  await shot(page, { path: ".screenshots/file-clipboard-paste-linen.png" });
});

/* ------------------------------------------------------------------ */
/* G. Multi-root: root header "Paste here" and cross-root copy/cut     */
/* ------------------------------------------------------------------ */
await resetOverlay("/?scene=multiroot&theme=ink&lang=zh");

await step("multi-root root header pastes a copied file across roots", async () => {
  const atlas = page.locator('section[data-root="/Users/demo/atlas"]');
  const research = page.locator('section[data-root="/Users/demo/research"]');
  await atlas.locator('[data-rel="README.md"]').first().click({ button: "right" });
  await menu().waitFor();
  await chooseMenuItem("复制");
  await research.locator(".explorer-root__head").click({ button: "right", position: { x: 120, y: 10 } });
  await menu().waitFor();
  const labels = await menuLabels();
  if (!labels.includes("粘贴到此处")) throw new Error("root header menu lost Paste here: " + labels.join(", "));
  await clearToasts();
  await chooseMenuItem("粘贴到此处");
  await research.locator('[data-rel="README 副本.md"]').first().waitFor();
  await toastShown("README 副本.md", "cross-root paste toast is wrong");
  await shot(page, { path: ".screenshots/file-clipboard-multiroot.png" });
});

await step("multi-root cut + root paste moves a file to another root", async () => {
  await waitForNoToast();
  const atlas = page.locator('section[data-root="/Users/demo/atlas"]');
  const research = page.locator('section[data-root="/Users/demo/research"]');
  await atlas.locator('[data-rel="CHANGELOG.md"]').first().click({ button: "right" });
  await menu().waitFor();
  await chooseMenuItem("剪切");
  await research.locator(".explorer-root__head").click({ button: "right", position: { x: 120, y: 10 } });
  await menu().waitFor();
  await chooseMenuItem("粘贴到此处");
  await research.locator('[data-rel="CHANGELOG.md"]').first().waitFor();
  await atlas.locator('[data-rel="CHANGELOG.md"]').first().waitFor({ state: "detached" });
});

/* ------------------------------------------------------------------ */
/* Report                                                              */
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
