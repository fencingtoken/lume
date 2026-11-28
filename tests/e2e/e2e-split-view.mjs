// Split viewer (task-44) — browser mock coverage.
//
// VS Code-style two-pane reading: "Open to the Side" from the tab context menu
// and the command palette, a draggable persisted divider (25–75%), per-pane
// headers/focus/swap/close, cross-root multi-root tabs, tab-close and workspace
// switch cleanup, editing + saving in the secondary pane, command palette
// entries, and 980 px responsive layout. Ink + Linen screenshots.
//
// Run with the shared dev server: node tests/e2e/e2e-split-view.mjs
import { animationsDone, baseUrl, clipboardPermissions, frames, getBrowser, quiet, shot, until, gotoApp, reloadApp, resetApp } from "./harness.mjs";

const base = baseUrl;
const RATIO_KEY = "lume.split.ratio";
const ATLAS = "/Users/demo/atlas";
const README_ID = "file:" + ATLAS + "/README.md";
const MAIN_ID = "file:" + ATLAS + "/src/main.rs";
const PLAN_ID = "file:/Users/demo/research/docs/plan.md";

const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  permissions: clipboardPermissions,
});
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
    await shot(page, { path: ".screenshots/split-view-fail.png" }).catch(() => undefined);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function goto(path) {
  await gotoApp(page, base + path);
}

/** Deterministic scene: clear overlays + the persisted divider, then rehydrate. */
async function reset(scene = "docs", theme = "ink", width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await resetApp(
    page,
    base + "/?scene=" + scene + "&theme=" + theme + "&lang=zh",
    (key) => {
      sessionStorage.clear();
      localStorage.removeItem(key);
    },
    RATIO_KEY,
  );
  await page.locator("[data-rel]").first().waitFor();
  // Let the tree entrance stagger settle before clicking rows.
  await animationsDone(page);
  await quiet(page, { idleMs: 150 });
}

const row = (rel) => page.locator('[data-rel="' + rel + '"]').first();
const tabById = (id) => page.locator('.tabbar__tab[data-tab-id="' + id + '"]').first();
const splitView = () => page.locator(".app-viewer");
const primaryPane = () => page.locator(".app-viewer__pane--primary");
const secondaryPane = () => page.locator(".app-viewer__pane--secondary");
const secondaryHeader = () => page.locator(".split-pane__title");
const menuItem = (label) => page.getByRole("menuitem", { name: label, exact: true });

async function openTreeFile(rel) {
  const target = row(rel);
  await target.scrollIntoViewIfNeeded();
  await target.click();
  await quiet(page, { idleMs: 150 });
}

async function openTabMenu(tabId) {
  await tabById(tabId).scrollIntoViewIfNeeded();
  await tabById(tabId).click({ button: "right" });
  await page.locator(".lm-menu").waitFor();
}

async function menuLabels() {
  return page.locator(".lm-menu .lm-menu__label").allInnerTexts();
}

async function closeMenu() {
  await page.keyboard.press("Escape");
  await page.locator(".lm-menu").waitFor({ state: "detached" });
}

async function openToSide(tabId) {
  await openTabMenu(tabId);
  await menuItem("在侧边打开").click();
  await page.locator(".lm-menu").waitFor({ state: "detached" });
  await page.locator('.app-viewer[data-split="true"]').waitFor();
  await quiet(page, { idleMs: 150 });
  await animationsDone(page);
}

async function splitRatio() {
  const raw = await splitView().getAttribute("data-split-ratio");
  return Number.parseFloat(raw ?? "NaN");
}

async function paneIds() {
  return {
    primary: await primaryPane().getAttribute("data-tab-id"),
    secondary: await secondaryPane().getAttribute("data-tab-id"),
  };
}

async function paletteSearch(query) {
  await page.keyboard.press("Meta+k");
  await page.locator(".palette").waitFor();
  await page.locator(".palette__input").fill(query);
  await page.locator(".palette__item").first().waitFor();
  await frames(page);
}

/* ------------------------------------------------------------------ */
/* 1. Open to the Side from the tab context menu                      */
/* ------------------------------------------------------------------ */
await reset();

await step("active tab cannot open to the side; two tabs are required", async () => {
  assert((await splitView().getAttribute("data-split")) === "false", "split should start closed");
  await openTabMenu(README_ID);
  const labels = await menuLabels();
  assert(labels.includes("在侧边打开"), "missing open-to-side item: " + labels.join(" | "));
  assert(!labels.includes("关闭分屏"), "close-split must not show while closed");
  assert(await menuItem("在侧边打开").isDisabled(), "active tab must not open to the side");
  await closeMenu();
});

await step("tab menu copies the absolute and relative path with a copied notice", async () => {
  for (const [label, expected] of [
    ["复制绝对路径", ATLAS + "/README.md"],
    ["复制相对路径", "README.md"],
  ]) {
    // Start from a known clipboard so a stale value cannot pass the check.
    await page.evaluate(() => navigator.clipboard.writeText("lume-e2e-empty"));
    await until(async () => {
      const text = await page.evaluate(() => navigator.clipboard.readText());
      assert(text === "lume-e2e-empty", "clipboard not cleared: " + text);
    });
    await openTabMenu(README_ID);
    await menuItem(label).click();
    await page.locator(".lm-menu").waitFor({ state: "detached" });
    await until(async () => {
      const text = await page.evaluate(() => navigator.clipboard.readText());
      assert(text === expected, label + " copied " + JSON.stringify(text));
    });
    await until(async () => {
      const notice = page.locator('.tabbar-toast[data-copy-result="ok"]');
      assert((await notice.count()) === 1, "copied notice missing after " + label);
      assert((await notice.innerText()).includes("已复制"), "notice text: " + (await notice.innerText()));
    });
  }
});

await step("open-to-side splits the viewer beside the active tab", async () => {
  await openTreeFile("src/main.rs");
  await openTabMenu(README_ID);
  assert(!(await menuItem("在侧边打开").isDisabled()), "inactive tab should be openable to the side");
  await menuItem("在侧边打开").click();
  await page.locator(".lm-menu").waitFor({ state: "detached" });
  await page.locator('.app-viewer[data-split="true"]').waitFor().catch(() => {});
  await quiet(page, { idleMs: 150 });

  assert((await splitView().getAttribute("data-split")) === "true", "split did not open");
  assert((await page.locator(".app-viewer__pane").count()) === 2, "expected exactly two panes");
  const ids = await paneIds();
  assert(ids.primary === MAIN_ID, "primary tab=" + ids.primary);
  assert(ids.secondary === README_ID, "secondary tab=" + ids.secondary);
  assert((await secondaryHeader().innerText()) === "README.md", "secondary header title mismatch");
  assert((await page.locator(".app-viewer__pane--secondary .md-viewer").count()) === 1, "secondary viewer missing");
  assert((await page.locator(".app-viewer__pane--primary .cm-content").count()) === 1, "primary editor missing");
  await shot(page, { path: ".screenshots/split-view-ink.png" });
});

await step("the secondary tab carries a small split marker", async () => {
  assert((await tabById(README_ID).locator(".tabbar__split").count()) === 1, "secondary tab marker missing");
  assert(
    (await tabById(README_ID).getAttribute("class")).includes("is-split"),
    "secondary tab missing is-split class",
  );
  assert((await tabById(MAIN_ID).locator(".tabbar__split").count()) === 0, "primary tab must not be marked");
});

await step("context menu offers Close Split while split is open", async () => {
  await openTabMenu(MAIN_ID);
  const labels = await menuLabels();
  assert(labels.includes("关闭分屏"), "missing close-split item: " + labels.join(" | "));
  assert(await menuItem("在侧边打开").isDisabled(), "active tab must stay unavailable for open-to-side");
  await closeMenu();
});

/* ------------------------------------------------------------------ */
/* 2. Divider: drag, keyboard, double-click reset, persistence        */
/* ------------------------------------------------------------------ */
await step("divider drag changes the ratio and persists it", async () => {
  assert(Math.abs((await splitRatio()) - 0.5) < 0.001, "default ratio is not 50%");
  const before = await secondaryPane().boundingBox();
  const divider = await page.locator(".app-splitter").boundingBox();
  assert(divider && divider.width === 5, "divider hit area is not 5px: " + JSON.stringify(divider));
  await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2);
  await page.mouse.down();
  await page.mouse.move(divider.x - 130, divider.y + divider.height / 2, { steps: 8 });
  await page.mouse.up();
  await frames(page);
  await animationsDone(page);

  const ratio = await splitRatio();
  assert(ratio > 0.55, "drag did not widen the secondary pane: " + ratio);
  const after = await secondaryPane().boundingBox();
  assert(after.width > before.width + 80, "secondary pane did not grow: " + before.width + " -> " + after.width);
  const stored = await page.evaluate((key) => Number(localStorage.getItem(key)), RATIO_KEY);
  assert(Math.abs(stored - ratio) < 0.003, "localStorage ratio " + stored + " != " + ratio);
});

await step("divider keyboard arrows adjust the ratio and double-click resets 50%", async () => {
  await page.locator(".app-splitter").focus();
  const before = await splitRatio();
  for (let index = 0; index < 5; index += 1) await page.keyboard.press("ArrowLeft");
  await frames(page);
  const after = await splitRatio();
  assert(after > before, "ArrowLeft did not widen the secondary pane: " + before + " -> " + after);
  assert(after <= 0.75, "ratio exceeded the 75% cap: " + after);

  await page.locator(".app-splitter").dblclick();
  await until(async () => {
    assert(Math.abs((await splitRatio()) - 0.5) < 0.001, "double-click did not reset the ratio");
  });
});

/* ------------------------------------------------------------------ */
/* 3. Swap + focus controls                                           */
/* ------------------------------------------------------------------ */
await step("swap exchanges both panes without closing either tab", async () => {
  const before = await paneIds();
  await page.locator('.split-pane__actions button[aria-label="与主窗格交换"]').click();
  await until(async () => assert((await paneIds()).primary === before.secondary, "swap not applied"));
  const after = await paneIds();
  assert(after.primary === before.secondary, "primary did not receive the old secondary tab");
  assert(after.secondary === before.primary, "secondary did not receive the old primary tab");
  assert((await page.locator(".tabbar__tab").count()) === 2, "swap changed the tab count");
  assert((await secondaryHeader().innerText()) === "main.rs", "header did not follow the swap");
});

await step("focus control follows the pane and the outline changes with it", async () => {
  // After the swap README.md is primary and main.rs is secondary.
  await page.locator('.split-pane__actions button[aria-label="聚焦副窗格"]').click();
  await until(async () => {
    assert((await splitView().getAttribute("data-focused-pane")) === "secondary", "focus did not move to secondary");
  });
  // Click the document metadata row (plain text) rather than the body: the body
  // contains the cover image, and clicking an image intentionally opens it.
  await page.locator(".app-viewer__pane--primary .md-meta").click();
  await until(async () => {
    assert((await splitView().getAttribute("data-focused-pane")) === "primary", "focus did not return to primary");
  });
});

/* ------------------------------------------------------------------ */
/* 4. Editing and saving in the secondary pane                        */
/* ------------------------------------------------------------------ */
await step("editing in the secondary pane marks its tab dirty and Cmd+S saves it", async () => {
  // Ensure main.rs is the secondary tab.
  const ids = await paneIds();
  if (ids.secondary !== MAIN_ID) {
    await page.locator('.split-pane__actions button[aria-label="与主窗格交换"]').click();
    await until(async () => assert((await paneIds()).secondary === MAIN_ID, "swap not applied"));
  }
  const editor = page.locator(".app-viewer__pane--secondary .cm-content").first();
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("// e2e-split-marker");
  await page.locator(".split-pane__dirty").first().waitFor({ timeout: 5000 }).catch(() => {});

  assert(
    (await tabById(MAIN_ID).locator(".tabbar__dirty").count()) === 1,
    "secondary tab dirty dot missing",
  );
  assert((await page.locator(".split-pane__dirty").count()) === 1, "secondary header dirty dot missing");
  await page.keyboard.press("Meta+s");
  await tabById(MAIN_ID).locator(".tabbar__dirty").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  assert(
    (await tabById(MAIN_ID).locator(".tabbar__dirty").count()) === 0,
    "secondary tab stayed dirty after save",
  );
  const saved = await page.evaluate(() => sessionStorage.getItem("lume.mock.edits.v1") ?? "");
  assert(saved.includes("e2e-split-marker"), "secondary save did not reach the mock disk");
  assert(
    (await page.locator(".app-viewer__pane--secondary .cm-content").innerText()).includes("e2e-split-marker"),
    "secondary editor lost the text",
  );
  assert((await splitView().getAttribute("data-split")) === "true", "saving closed the split");
});

/* ------------------------------------------------------------------ */
/* 5. Cleanup: activate the secondary tab, close split, close tabs    */
/* ------------------------------------------------------------------ */
await step("activating the secondary tab closes the split instead of duplicating it", async () => {
  const ids = await paneIds();
  assert(ids.secondary === MAIN_ID, "setup: main.rs should be secondary");
  await tabById(MAIN_ID).click();
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "false", "split survived activating the secondary tab");
    assert((await page.locator(".app-viewer__pane").count()) === 1, "a duplicate pane was left behind");
  });
});

await step("closing the split keeps the secondary tab open in the tab bar", async () => {
  await openToSide(README_ID);
  await page.locator('.split-pane__actions button[aria-label="关闭分屏"]').click();
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "false", "close split did not close");
    assert((await page.locator(".tabbar__tab").count()) === 2, "close split closed a tab");
    assert((await page.locator(".tabbar__split").count()) === 0, "split marker survived close split");
  });
});

await step("closing the secondary tab clears the split automatically", async () => {
  await openToSide(README_ID);
  await tabById(README_ID).locator(".tabbar__close").click();
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "false", "split stayed open after closing its tab");
    assert((await page.locator(".app-viewer__pane").count()) === 1, "pane count after tab close is " + (await page.locator(".app-viewer__pane").count()));
    assert((await page.locator(".tabbar__tab").count()) === 1, "expected only main.rs to remain");
    assert((await tabById(MAIN_ID).count()) === 1, "the primary tab was closed by mistake");
  });
});

/* ------------------------------------------------------------------ */
/* 6. Workspace switch + divider persistence across a reload          */
/* ------------------------------------------------------------------ */
await step("switching workspace clears a split that cannot cross workspaces", async () => {
  await reset();
  await openTreeFile("src/main.rs");
  await openToSide(README_ID);
  assert((await splitView().getAttribute("data-split")) === "true", "setup: split did not open");
  await page.locator("button.ws-switcher").click();
  await page.locator('.ws-switcher-item[data-workspace-id="/Users/demo/field-notes"]').click();
  await page.locator("[data-rel]").first().waitFor();
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "false", "split survived a workspace switch");
  });
  await page.locator("button.ws-switcher").click();
  await page.locator('.ws-switcher-item[data-workspace-id="' + ATLAS + '"]').click();
  await page.locator('[data-rel="README.md"]').first().waitFor();
  // Absence check: give a wrongly restored split time to reappear.
  await page.waitForTimeout(400);
  assert((await splitView().getAttribute("data-split")) === "false", "split came back after switching back");
});

await step("the divider ratio survives a reload (localStorage)", async () => {
  await openTreeFile("src/main.rs");
  await openToSide(README_ID);
  await page.locator(".app-splitter").focus();
  for (let index = 0; index < 5; index += 1) await page.keyboard.press("ArrowLeft");
  await frames(page);
  const ratio = await splitRatio();
  assert(ratio > 0.55, "setup: ratio did not change: " + ratio);
  await reloadApp(page);
  await page.locator("[data-rel]").first().waitFor();
  // Absence check: give a wrongly restored split time to reappear.
  await page.waitForTimeout(500);
  assert((await splitView().getAttribute("data-split")) === "false", "split is runtime-only and should not restore");
  const restored = await splitRatio();
  assert(Math.abs(restored - ratio) < 0.002, "ratio not restored: " + restored + " vs " + ratio);
});

/* ------------------------------------------------------------------ */
/* 7. Command palette entries                                         */
/* ------------------------------------------------------------------ */
await step("command palette opens the active tab to the side", async () => {
  await reset();
  await openTreeFile("src/main.rs");
  await paletteSearch("打开到侧边");
  const labels = await page.locator(".palette__item").allInnerTexts();
  assert(labels.some((label) => label.includes("将当前标签页打开到侧边")), "palette item missing: " + labels.join(" | "));
  await page.keyboard.press("Enter");
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "true", "palette command did not open the split");
  });
  const ids = await paneIds();
  assert(ids.secondary === MAIN_ID, "active tab should move to the secondary pane: " + ids.secondary);
  assert(ids.primary === README_ID, "left neighbour should become primary: " + ids.primary);
});

await step("command palette closes the split", async () => {
  await paletteSearch("关闭分屏");
  const labels = await page.locator(".palette__item").allInnerTexts();
  assert(labels.some((label) => label.includes("关闭分屏")), "palette item missing: " + labels.join(" | "));
  await page.keyboard.press("Enter");
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "false", "palette command did not close the split");
  });
});

/* ------------------------------------------------------------------ */
/* 8. Multi-root: a secondary tab from another root                   */
/* ------------------------------------------------------------------ */
await step("a secondary tab can come from another root of the same group", async () => {
  await reset("multiroot");
  await openToSide(PLAN_ID);
  const ids = await paneIds();
  assert(ids.primary === README_ID, "primary=" + ids.primary);
  assert(ids.secondary === PLAN_ID, "secondary=" + ids.secondary);
  assert((await secondaryHeader().innerText()) === "plan.md", "header=" + (await secondaryHeader().innerText()));
  await page.locator(".app-viewer__pane--secondary .md-doc").waitFor();
  await page.locator('.tabbar__tab[data-tab-id="' + PLAN_ID + '"] .tabbar__split').waitFor();
  await shot(page, { path: ".screenshots/split-view-multiroot-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 9. 980 px responsive layout                                        */
/* ------------------------------------------------------------------ */
await step("both panes stay usable at 980 px without horizontal overflow", async () => {
  await reset("multiroot", "ink", 980, 620);
  await openToSide(PLAN_ID);

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert(overflow.scrollWidth <= overflow.innerWidth, "horizontal overflow at 980: " + JSON.stringify(overflow));
  const primary = await primaryPane().boundingBox();
  const secondary = await secondaryPane().boundingBox();
  assert(primary.width > 250 && secondary.width > 250, "panes too narrow: " + primary.width + " / " + secondary.width);
  // The outline yields its space to the two viewers at this width.
  assert((await page.locator(".app-outline").count()) === 0, "outline should hide while split at 980");
  const toolbar = await page.locator(".app-viewer__pane--primary .md-toolbar").evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  assert(toolbar.scrollWidth <= toolbar.clientWidth + 1, "narrow pane toolbar overflows: " + JSON.stringify(toolbar));
  await shot(page, { path: ".screenshots/split-view-980-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 10. Linen theme screenshot at full size                             */
/* ------------------------------------------------------------------ */
await step("split view renders in the linen theme", async () => {
  await reset("docs", "linen", 1440, 900);
  await openTreeFile("src/main.rs");
  await openToSide(README_ID);
  await until(async () => {
    assert((await splitView().getAttribute("data-split")) === "true", "linen split did not open");
  });
  await shot(page, { path: ".screenshots/split-view-linen.png" });
});

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */
const failed = results.filter((result) => !result.ok);
console.log("");
console.log("passed " + (results.length - failed.length) + "/" + results.length);
if (failed.length > 0) {
  for (const failure of failed) console.log("FAILED: " + failure.name + " :: " + failure.error);
}
if (errors.length > 0) {
  console.log("console/page errors:");
  for (const error of errors) console.log("  " + error);
}
await browser.close();
process.exit(failed.length === 0 && errors.length === 0 ? 0 : 1);
