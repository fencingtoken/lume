// Workspaces: create, manage (add/remove/reload roots) and multi-root groups.
// Each suite is one former script with its own context; run one alone with
// LUME_E2E_GREP=<suite> node tests/e2e/e2e-workspace.mjs or node tests/e2e/run-all.mjs <suite>.
import * as harness from "./harness.mjs";

// Folder → workspace creation flow.
await harness.suite("workspace-create", async () => {
const { baseUrl, getBrowser, quiet, shot, until, gotoApp } = harness;
const base = baseUrl;
const ATLAS = "/Users/demo/atlas";
const RESEARCH = "/Users/demo/research";
const SAVE = "/Users/demo/created.code-workspace";
const results = [];
const errors = [];
const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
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

const menu = (payload) =>
  page.evaluate((id) => window.dispatchEvent(new CustomEvent("lume:menu", { detail: id })), payload);

await gotoApp(page, base + "/?scene=docs&theme=linen&lang=zh");
await page.locator(".explorer-row").first().waitFor({ timeout: 12000 });

await step("folder mode has no add-folder header action", async () => {
  if ((await page.locator('.explorer-actions button[aria-label="打开文件夹…"]').count()) !== 0) {
    throw new Error("folder mode still offers add-folder");
  }
});

await step("open folder as workspace asks for a spec and creates one", async () => {
  await page.evaluate((save) => {
    window.__lumeMockOpen = { folder: "/Users/demo/atlas", workspaceSavePath: save };
  }, SAVE);
  await menu("open-folder-as-workspace");
  await page.locator(".workspace-create").waitFor({ timeout: 4000 });
  const folders = await page.locator(".workspace-create__folder").count();
  if (folders !== 1) throw new Error("expected one initial folder, got " + folders);
  await page.evaluate(() => { window.__lumeMockOpen = { ...(window.__lumeMockOpen ?? {}), folder: "/Users/demo/research" }; });
  await page.locator(".workspace-create__add").click();
  await until(async () => {
    if ((await page.locator(".workspace-create__folder").count()) !== 2) throw new Error("second folder was not added");
  });
  await page.locator(".workspace-create input").first().fill("Team Workspace");
  await page.locator(".workspace-create__path .lm-btn").click();
  await quiet(page, { idleMs: 150 });
  await page.locator(".workspace-create .lm-btn--primary").click();
  await page.locator(".explorer-root").first().waitFor({ timeout: 8000 });
  const roots = await page.locator(".explorer-root").count();
  if (roots !== 2) throw new Error("workspace has " + roots + " roots");
  const names = await page.locator(".explorer-root__name").allInnerTexts();
  if (names.join("|") !== "atlas|research") throw new Error("root names: " + names.join("|"));
  const title = (await page.locator(".ws-switcher__name").innerText()).trim();
  if (title !== "Team Workspace") throw new Error("workspace title: " + title);
  const stored = await page.evaluate((path) => window.__lumeMockOpen?.specFiles?.[path] ?? null, SAVE);
  if (!stored || stored.folders.length !== 2) throw new Error("spec file was not created: " + JSON.stringify(stored));
  await shot(page, { path: ".screenshots/workspace-create-linen.png" });
});

await step("cancelling the create dialog leaves no workspace", async () => {
  await page.evaluate(() => { window.__lumeMockOpen = { ...(window.__lumeMockOpen ?? {}), folder: "/Users/demo/notes", workspaceSavePath: "/Users/demo/cancel.code-workspace" }; });
  await menu("open-folder-as-workspace");
  await page.locator(".workspace-create").waitFor({ timeout: 4000 });
  await page.locator(".workspace-create .lm-btn--ghost").click();
  await page.locator(".workspace-create").waitFor({ state: "detached", timeout: 3000 });
  const workspaces = await page.evaluate(() => window.localStorage.getItem("lume:session"));
  // The open Team Workspace remains, but no cancel workspace was added.
  const title = (await page.locator(".ws-switcher__name").innerText()).trim();
  if (title !== "Team Workspace") throw new Error("cancel changed active workspace: " + title);
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 10) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Multi-root workspace management (task-36) browser coverage.
//
// Drives the real store through the browser mock: open a 3-root
// `.code-workspace` group scene, then add a folder root, remove a root with the
// confirmation dialog, reload the spec fixture (roots added/removed, tabs
// preserved/closed), surface an inline error for a missing spec, prove the group
// survives a relaunch, and finally remove the last root back to Welcome.
// Screenshots land in .screenshots/workspace-manage-*.png.
await harness.suite("workspace-manage", async () => {
const { baseUrl, frames, getBrowser, quiet, shot, until, gotoApp, persisted } = harness;
const base = baseUrl;
const GROUP = "lume";
const GROUP_ID = "workspace:/Users/demo/lume.code-workspace";
const SPEC = "/Users/demo/lume.code-workspace";
const ATLAS = "/Users/demo/atlas";
const NOTES = "/Users/demo/field-notes";
const RESEARCH = "/Users/demo/research";
const LAB = "/Users/demo/lab";
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(10000);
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

const setMockOpen = (value) =>
  page.evaluate((next) => {
    window.__lumeMockOpen = next;
  }, value);

async function rootSections() {
  await page.locator(".explorer-root").first().waitFor({ timeout: 6000 });
  return page.locator(".explorer-root").count();
}

const rootSection = (root) => page.locator('.explorer-root[data-root="' + root + '"]');

async function groupMenu() {
  await page.locator('[data-workspace-menu="group"]').click();
  await page.locator(".lm-menu").waitFor({ timeout: 3000 });
}

async function rootMenu(root) {
  await page.locator('[data-root-menu="' + root + '"]').click();
  await page.locator(".lm-menu").waitFor({ timeout: 3000 });
}

async function menuLabels() {
  return page.locator(".lm-menu .lm-menu__label").allInnerTexts();
}

async function clickMenu(label) {
  await page.locator(".lm-menu .lm-menu__item", { hasText: label }).first().click();
}

async function closeMenu() {
  await page.keyboard.press("Escape");
  await page.locator(".lm-menu").waitFor({ state: "detached", timeout: 3000 });
}

async function openSwitcher() {
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
}

async function closeSwitcher() {
  await page.keyboard.press("Escape");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
}

async function waitManageToast(fragment, timeout = 6000) {
  await page.waitForFunction(
    (needle) => {
      const node = document.querySelector(".explorer-toast--manage");
      return Boolean(node && (node.textContent ?? "").includes(needle));
    },
    fragment,
    { timeout },
  );
}

async function waitManageError(fragment, timeout = 6000) {
  await page.waitForFunction(
    (needle) => {
      const node = document.querySelector("[data-workspace-error]");
      return Boolean(node && (node.textContent ?? "").includes(needle));
    },
    fragment,
    { timeout },
  );
}

async function dismissManageError() {
  const close = page.locator("[data-workspace-error] button");
  if ((await close.count()) === 0) return;
  await close.first().click();
  await page.locator("[data-workspace-error]").waitFor({ state: "detached", timeout: 3000 });
}

async function openFileFromRoot(root, dirs, file) {
  const section = rootSection(root);
  for (const dir of dirs) {
    const row = section.locator('.explorer-row[title="' + dir + '"]').first();
    await row.waitFor({ timeout: 6000 });
    if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
    await until(async () => {
      if ((await row.getAttribute("aria-expanded")) !== "true") throw new Error(dir + " did not expand");
    }).catch(() => {});
  }
  const fileRow = section.locator('.explorer-row[title="' + file + '"]').first();
  await fileRow.waitFor({ timeout: 6000 });
  await fileRow.dblclick();
  await quiet(page, { idleMs: 150 });
}

async function tabsText() {
  return page.locator(".tabbar__tab").allInnerTexts();
}

async function confirmRemoveRoot({ expectName, expectText }) {
  await page.locator(".lm-modal").waitFor({ timeout: 4000 });
  const modal = page.locator(".lm-modal");
  const body = await modal.innerText();
  if (expectName && !body.includes(expectName)) {
    throw new Error("confirmation does not name the root: " + body.slice(0, 160));
  }
  if (expectText && !body.includes(expectText)) {
    throw new Error("confirmation misses \"" + expectText + "\": " + body.slice(0, 200));
  }
  await modal.locator(".lm-btn--danger").click();
  await page.locator(".lm-modal").waitFor({ state: "detached", timeout: 5000 });
}

async function filesPane() {
  // Clicking the already-active rail item collapses the sidebar, so only click
  // when the Files view is not the active, open sidebar pane.
  const button = page.locator('.activity-rail button[aria-label="文件"]').first();
  if ((await button.count()) === 0) return;
  const isActive = await button.evaluate(
    (el) => Boolean(el.parentElement?.classList.contains("is-active")),
  );
  if (isActive) return;
  await button.click();
  await page.locator(".explorer-root").first().waitFor({ timeout: 5000 });
  await frames(page);
}

async function cycleThemeTo(theme) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await page.evaluate(() => document.documentElement.dataset.theme);
    if (current === theme) return;
    await page.keyboard.press("Meta+l");
    await until(async () => {
      if ((await page.evaluate(() => document.documentElement.dataset.theme)) === current) throw new Error("theme did not change");
    });
  }
  throw new Error("theme " + theme + " not reached");
}

await gotoApp(page, base + "/?scene=multiroot&theme=ink&lang=zh");
await page.locator(".md-scroll").first().waitFor({ timeout: 15000 });
await quiet(page);

/* ------------------------------------------------------------------ */
/* 1. Overflow menus: group + root, items, Escape / outside dismiss    */
/* ------------------------------------------------------------------ */
await step("group overflow menu lists add, reload and reveal; Escape and outside click close it", async () => {
  await page.locator('[data-workspace-menu="group"]').waitFor({ timeout: 5000 });
  await groupMenu();
  const labels = await menuLabels();
  for (const expected of ["添加文件夹到工作区…", "重新加载工作区文件", "在访达中显示工作区文件", "从 Lume 移除"]) {
    if (!labels.some((label) => label.includes(expected))) {
      throw new Error("missing menu item " + expected + " in " + labels.join(" | "));
    }
  }
  // Folding the root sections has its own visible control in the header.
  if (labels.some((label) => label.includes("折叠所有文件夹") || label.includes("展开所有文件夹"))) {
    throw new Error("group menu duplicates the fold-roots control: " + labels.join(" | "));
  }
  // Adding a folder lives in this menu only, not as a header icon as well.
  if ((await page.locator('.explorer-actions button[aria-label="添加文件夹到工作区…"]').count()) !== 0) {
    throw new Error("header still duplicates add-folder");
  }
  await shot(page, { path: ".screenshots/workspace-manage-menu-ink.png" });
  await closeMenu();
  await groupMenu();
  // Outside click (explorer body, away from the menu) dismisses.
  await page.mouse.click(160, 420);
  await page.locator(".lm-menu").waitFor({ state: "detached", timeout: 3000 });
});

await step("root overflow menu exposes reveal and the dangerous remove action only", async () => {
  await rootMenu(ATLAS);
  const labels = await menuLabels();
  for (const expected of ["在访达中显示", "从工作区移除此文件夹"]) {
    if (!labels.some((label) => label.includes(expected))) {
      throw new Error("missing root menu item " + expected + " in " + labels.join(" | "));
    }
  }
  // Group actions stay in the group menu.
  if (labels.some((label) => label.includes("添加文件夹到工作区") || label.includes("重新加载工作区文件"))) {
    throw new Error("root menu repeats group actions: " + labels.join(" | "));
  }
  const danger = page.locator(".lm-menu .lm-menu__item.is-danger");
  if ((await danger.count()) !== 1) throw new Error("remove root is not marked dangerous");
  await closeMenu();
});

/* ------------------------------------------------------------------ */
/* 2. Remove a root: confirm names it, files stay, its tabs close      */
/* ------------------------------------------------------------------ */
await step("removing a root confirms by name, keeps files on disk and closes only its tabs", async () => {
  await openFileFromRoot(NOTES, [], "2026-11-20-reading-surface.md");
  const before = await tabsText();
  if (!before.some((text) => text.includes("reading-surface"))) {
    throw new Error("notes tab did not open: " + before.join(" | "));
  }
  // Cancel first: nothing may change.
  await rootMenu(NOTES);
  await clickMenu("从工作区移除此文件夹");
  await page.locator(".lm-modal").waitFor({ timeout: 4000 });
  const modalText = await page.locator(".lm-modal").innerText();
  if (!modalText.includes("field-notes")) throw new Error("dialog does not name the root");
  if (!modalText.includes("不会删除磁盘上的任何文件")) throw new Error("dialog does not say files are kept");
  await shot(page, { path: ".screenshots/workspace-manage-remove-confirm-ink.png" });
  await page.locator(".lm-modal .lm-btn--ghost").click();
  await page.locator(".lm-modal").waitFor({ state: "detached", timeout: 3000 });
  if ((await rootSections()) !== 3) throw new Error("cancelled removal changed roots");
  // Confirm.
  await rootMenu(NOTES);
  await clickMenu("从工作区移除此文件夹");
  await confirmRemoveRoot({ expectName: "field-notes", expectText: "不会删除磁盘上的任何文件" });
  await waitManageToast("已从工作区移除「field-notes」");
  const sections = await rootSections();
  if (sections !== 2) throw new Error("expected 2 roots after removal, got " + sections);
  if ((await rootSection(NOTES).count()) !== 0) throw new Error("removed root section survived");
  const tabs = await tabsText();
  if (tabs.some((text) => text.includes("reading-surface"))) throw new Error("tab under removed root survived: " + tabs.join(" | "));
  if (!tabs.some((text) => text.includes("README.md"))) throw new Error("unrelated atlas tab was closed: " + tabs.join(" | "));
});

/* ------------------------------------------------------------------ */
/* 3. Add a folder (keyboard activated menu) → tree/tabs/search update */
/* ------------------------------------------------------------------ */
await step("add folder via the keyboard menu appends a mock root and refreshes tree, tabs and search", async () => {
  await setMockOpen({ folder: LAB });
  // Open with the mouse, activate the first item with the keyboard.
  await groupMenu();
  await page.keyboard.press("ArrowDown");
  await page.locator(".lm-menu__item.is-active").first().waitFor({ timeout: 3000 }).catch(() => {});
  await page.keyboard.press("Enter");
  await page.locator(".lm-menu").waitFor({ state: "detached", timeout: 3000 });
  await waitManageToast("已将「lab」添加到工作区");
  const sections = await rootSections();
  if (sections !== 3) throw new Error("expected 3 roots after add, got " + sections);
  await rootSection(LAB).waitFor({ timeout: 5000 });
  const name = await rootSection(LAB).locator(".explorer-root__name").innerText();
  if (name !== "lab") throw new Error("new root name: " + name);
  // The tree for the new root renders (mock generic inventory).
  await rootSection(LAB).locator(".explorer-row").first().waitFor({ timeout: 5000 });
  // Root count is visible in the group header and in the switcher entry.
  const count = await page.locator(".explorer-multiroot__count").getAttribute("data-root-count");
  if (count !== "3") throw new Error("header root count: " + count);
  await openSwitcher();
  const hint = await page.locator('.ws-switcher-item[data-workspace-id="' + GROUP_ID + '"] .ws-switcher-item__folders').getAttribute("data-root-count");
  if (hint !== "3") throw new Error("switcher root count: " + hint);
  await closeSwitcher();
  // Open a file from the new root: unified tab set updates.
  await openFileFromRoot(LAB, [], "README.md");
  const tabs = await tabsText();
  if (!tabs.some((text) => text.includes("README.md"))) throw new Error("lab tab did not open: " + tabs.join(" | "));
  await shot(page, { path: ".screenshots/workspace-manage-added-ink.png" });
  // Search fans out to the new root.
  await page.locator('.activity-rail button[aria-label="搜索"]').click();
  const input = page.locator(".search-panel input").first();
  await input.waitFor({ timeout: 5000 });
  await input.fill("read");
  await page.locator(".search-group").first().waitFor({ timeout: 8000 });
  // Results stream in per root; wait for the list to stop growing.
  await quiet(page, { idleMs: 300 });
  const badges = Array.from(new Set(await page.locator(".search-file-root").allInnerTexts()));
  if (!badges.includes("lab")) throw new Error("search did not include the added root: " + badges.join(","));
  const scope = await page.locator(".search-scope").innerText();
  if (!scope.includes("3 个文件夹")) throw new Error("search scope root count: " + scope);
  await filesPane();
});

/* ------------------------------------------------------------------ */
/* 4. Duplicate root is rejected inline (scope untouched)              */
/* ------------------------------------------------------------------ */
await step("adding the same folder twice is rejected inline without changing the roots", async () => {
  await setMockOpen({ folder: LAB });
  await groupMenu();
  await clickMenu("添加文件夹到工作区…");
  await waitManageError("已在此工作区中");
  const text = await page.locator("[data-workspace-error]").innerText();
  if (!text.includes("lab")) throw new Error("duplicate error does not name the folder: " + text);
  if ((await rootSections()) !== 3) throw new Error("duplicate add changed the root count");
  await dismissManageError();
});

/* ------------------------------------------------------------------ */
/* 5. Paper theme screenshot of the new management menu                */
/* ------------------------------------------------------------------ */
await step("workspace menus render in the paper theme at 1440", async () => {
  await cycleThemeTo("paper");
  await rootMenu(ATLAS);
  const labels = await menuLabels();
  if (!labels.some((label) => label.includes("从工作区移除此文件夹"))) throw new Error("remove root missing in paper theme");
  await shot(page, { path: ".screenshots/workspace-manage-paper.png" });
  await closeMenu();
  await cycleThemeTo("ink");
});

/* ------------------------------------------------------------------ */
/* 6. Reload the spec from the switcher: removes a root, keeps tabs    */
/* ------------------------------------------------------------------ */
await step("reload workspace file from the switcher drops a removed root and preserves surviving tabs", async () => {
  await setMockOpen({
    folder: LAB,
    specFiles: {
      [SPEC]: {
        folders: [
          { path: ATLAS, name: "atlas" },
          { path: RESEARCH, name: "research" },
        ],
        skipped: 0,
      },
    },
  });
  await openSwitcher();
  const reload = page.locator('.ws-switcher-action[data-action="reload-spec"]');
  await reload.waitFor({ timeout: 3000 });
  await reload.click();
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
  await waitManageToast("工作区文件已重新加载");
  const toast = await page.locator(".explorer-toast--manage").innerText();
  if (!toast.includes("移除 1")) throw new Error("reload toast lacks the removed count: " + toast);
  const sections = await rootSections();
  if (sections !== 2) throw new Error("expected 2 roots after reload, got " + sections);
  if ((await rootSection(LAB).count()) !== 0) throw new Error("stale root survived the reload");
  const tabs = await tabsText();
  // README.md exists in atlas and lab; the atlas tab must survive while the lab
  // copy closes with its root. plan.md from research must survive.
  if (!tabs.some((text) => text.includes("README.md"))) throw new Error("atlas README tab was closed: " + tabs.join(" | "));
  if (!tabs.some((text) => text.includes("plan.md"))) throw new Error("surviving research tab was closed: " + tabs.join(" | "));
  await shot(page, { path: ".screenshots/workspace-manage-reloaded-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 7. Reload again: adds a root and removes another, tabs follow       */
/* ------------------------------------------------------------------ */
await step("reload adds a folder and closes the tabs of the removed root only", async () => {
  await setMockOpen({
    folder: LAB,
    specFiles: {
      [SPEC]: {
        folders: [
          { path: ATLAS, name: "atlas" },
          { path: NOTES, name: "field-notes" },
        ],
        skipped: 0,
      },
    },
  });
  await groupMenu();
  await clickMenu("重新加载工作区文件");
  await waitManageToast("新增 1");
  const toast = await page.locator(".explorer-toast--manage").innerText();
  if (!toast.includes("移除 1")) throw new Error("reload toast lacks the removed count: " + toast);
  if ((await rootSections()) !== 2) throw new Error("reload did not apply the new root set");
  await rootSection(NOTES).waitFor({ timeout: 5000 });
  if ((await rootSection(RESEARCH).count()) !== 0) throw new Error("removed research root survived");
  const tabs = await tabsText();
  if (tabs.some((text) => text.includes("plan.md"))) throw new Error("tab under removed research root survived: " + tabs.join(" | "));
  if (!tabs.some((text) => text.includes("README.md"))) throw new Error("atlas tab was closed by reload: " + tabs.join(" | "));
  // The folder removed in step 2 comes back with the spec: its files still exist.
  await openFileFromRoot(NOTES, [], "2026-11-20-reading-surface.md");
  await page.locator(".md-content h1", { hasText: "Reading surface" }).first().waitFor({ timeout: 8000 });
});

/* ------------------------------------------------------------------ */
/* 8. Missing / unreadable spec → inline error, roots untouched        */
/* ------------------------------------------------------------------ */
await step("a missing workspace file fails inline and leaves the roots untouched", async () => {
  await setMockOpen({ specFiles: { [SPEC]: null } });
  await groupMenu();
  await clickMenu("重新加载工作区文件");
  await waitManageError("Could not read the workspace file");
  if ((await rootSections()) !== 2) throw new Error("failed reload changed the roots");
  await shot(page, { path: ".screenshots/workspace-manage-error-ink.png" });
  await dismissManageError();
  // Restore the fixture for the following steps.
  await setMockOpen({ specFiles: { [SPEC]: { folders: [{ path: ATLAS, name: "atlas" }, { path: NOTES, name: "field-notes" }], skipped: 0 } } });
});

/* ------------------------------------------------------------------ */
/* 9. Group, roots and tabs survive a relaunch                         */
/* ------------------------------------------------------------------ */
await step("group, roots and tabs survive a relaunch", async () => {
  await persisted(page); // the session is persisted on a 700 ms debounce
  await gotoApp(page, base + "/?theme=ink&lang=zh");
  await page.locator(".explorer-root").first().waitFor({ timeout: 12000 });
  await filesPane();
  if ((await rootSections()) !== 2) throw new Error("roots not restored");
  const names = await page.locator(".explorer-root__name").allInnerTexts();
  if (names.join("|") !== "atlas|field-notes") throw new Error("restored root order/names: " + names.join("|"));
  const chip = (await page.locator(".ws-switcher__name").innerText()).trim();
  if (chip !== GROUP) throw new Error("group not restored: " + chip);
  const tabs = await tabsText();
  if (!tabs.some((text) => text.includes("README.md"))) throw new Error("surviving tab not restored: " + tabs.join(" | "));
});

/* ------------------------------------------------------------------ */
/* 10. Switcher: current group actions + Escape / outside close        */
/* ------------------------------------------------------------------ */
await step("switcher exposes current-group actions and still closes on Escape or outside click", async () => {
  await openSwitcher();
  const actions = await page.locator(".ws-switcher-action").allInnerTexts();
  if (!actions.some((text) => text.includes("添加文件夹到工作区…"))) throw new Error("add-folder action missing: " + actions.join(" | "));
  if (!actions.some((text) => text.includes("重新加载工作区文件"))) throw new Error("reload action missing: " + actions.join(" | "));
  await shot(page, { path: ".screenshots/workspace-manage-switcher-ink.png" });
  await closeSwitcher();
  // Keyboard path still opens/closes: Enter on the current group chooses it.
  await openSwitcher();
  await page.keyboard.press("Enter");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
  await openSwitcher();
  await page.mouse.click(700, 300);
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
});

/* ------------------------------------------------------------------ */
/* 11. Remove the last root → group closes, Welcome returns            */
/* ------------------------------------------------------------------ */
await step("the last root cannot be removed; closing the workspace returns to Welcome", async () => {
  await rootMenu(NOTES);
  await clickMenu("从工作区移除此文件夹");
  await confirmRemoveRoot({ expectName: "field-notes" });
  await waitManageToast("已从工作区移除「field-notes」");
  if ((await rootSections()) !== 1) throw new Error("expected a single remaining root");
  await rootMenu(ATLAS);
  const removeItem = page.locator('.lm-menu .lm-menu__item', { hasText: "从工作区移除此文件夹" }).first();
  if (!(await removeItem.isDisabled())) throw new Error("last root was removable");
  await closeMenu();
  await shot(page, { path: ".screenshots/workspace-manage-last-root-ink.png" });
  await groupMenu();
  // Same wording and the same confirmation as the switcher's remove.
  const confirmed = new Promise((resolve) => {
    page.once("dialog", (dialog) => {
      resolve(dialog.message());
      void dialog.accept();
    });
  });
  await clickMenu("从 Lume 移除");
  const message = await confirmed;
  if (!String(message).includes("磁盘上的文件不会被改动")) throw new Error("remove confirmation: " + message);
  await page.locator(".welcome-screen").waitFor({ timeout: 8000 });
  if ((await page.locator(".explorer-root").count()) !== 0) throw new Error("roots survived the workspace close");
  await openSwitcher();
  if ((await page.locator(".ws-switcher-pop__empty").count()) !== 1) throw new Error("closed group is still listed");
  await closeSwitcher();
  await shot(page, { path: ".screenshots/workspace-manage-welcome-ink.png" });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 10) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

// Multi-root workspace (task-28) browser coverage.
//
// Drives the real store through the browser mock: open a 3-root
// `.code-workspace` through the native-menu seam, then exercise the unified
// tree, tabs, quick open, search, git sections, watchers, hydration and paper
// theme. Screenshots land in .screenshots/multiroot-*.png.
await harness.suite("multiroot", async () => {
const { baseUrl, frames, getBrowser, quiet, shot, until, gotoApp, persisted, storeImport } = harness;
const base = baseUrl;
const GROUP = "lume";
const ATLAS = "/Users/demo/atlas";
const NOTES = "/Users/demo/field-notes";
const RESEARCH = "/Users/demo/research";
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.setDefaultTimeout(10000);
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

const menu = (payload) =>
  page.evaluate((id) => window.dispatchEvent(new CustomEvent("lume:menu", { detail: id })), payload);

const setMockOpen = (value) =>
  page.evaluate((next) => {
    window.__lumeMockOpen = next;
  }, value);

async function waitToast(fragment, timeout = 6000) {
  await page.waitForFunction(
    (needle) =>
      Array.from(document.querySelectorAll(".app-toast__text")).some((node) =>
        (node.textContent ?? "").includes(needle),
      ),
    fragment,
    { timeout },
  );
}

async function clearToasts() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const close = page.locator(".app-toast__close").first();
    if ((await close.count()) === 0) return;
    await close.click().catch(() => undefined);
    await frames(page);
  }
}

async function activeWorkspaceName() {
  await page.locator(".ws-switcher").waitFor({ timeout: 5000 });
  return (await page.locator(".ws-switcher__name").innerText()).trim();
}

async function rootSections() {
  await page.locator(".explorer-root").first().waitFor({ timeout: 6000 });
  return page.locator(".explorer-root").count();
}

const rootSection = (root) => page.locator('.explorer-root[data-root="' + root + '"]');

async function openFileFromRoot(root, dirs, file) {
  const section = rootSection(root);
  for (const dir of dirs) {
    const row = section.locator('.explorer-row[title="' + dir + '"]').first();
    await row.waitFor({ timeout: 6000 });
    if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
    await until(async () => {
      if ((await row.getAttribute("aria-expanded")) !== "true") throw new Error(dir + " did not expand");
    }).catch(() => {});
  }
  const fileRow = section.locator('.explorer-row[title="' + file + '"]').first();
  await fileRow.waitFor({ timeout: 6000 });
  await fileRow.dblclick();
  await quiet(page, { idleMs: 150 });
}

// Meta+L steps to the next theme; wait for the switch before pressing again.
async function cycleTheme() {
  const before = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.keyboard.press("Meta+l");
  await until(async () => {
    const now = await page.evaluate(() => document.documentElement.dataset.theme);
    if (now === before) throw new Error("theme did not change from " + before);
  });
}

await gotoApp(page, base + "/?scene=docs&theme=ink&lang=zh");
await page.locator(".md-scroll").first().waitFor({ timeout: 15000 });
await quiet(page);

/* ------------------------------------------------------------------ */
/* 1. Open a .code-workspace → ONE group with three roots              */
/* ------------------------------------------------------------------ */
await step("Open Workspace File creates one group with three roots", async () => {
  await setMockOpen({
    workspaceSpec: {
      folders: [
        { path: ATLAS, name: "atlas" },
        { path: NOTES, name: "field-notes" },
        { path: RESEARCH, name: "research" },
      ],
      skipped: 0,
    },
  });
  await clearToasts();
  await menu("open-workspace-file");
  await waitToast("已打开工作区，包含 3 个文件夹");
  if ((await activeWorkspaceName()) !== GROUP) throw new Error("group was not activated");
  if ((await page.locator(".titlebar .ws-branch-chip").count()) !== 0) {
    throw new Error("multi-root workspace still shows a global branch chip");
  }
  const sections = await rootSections();
  if (sections !== 3) throw new Error("expected 3 root sections, got " + sections);
  const names = await page.locator(".explorer-root__name").allInnerTexts();
  if (names.join("|") !== "atlas|field-notes|research") throw new Error("root order/names: " + names.join("|"));
  // The visible meta-row button folds every root into a single header at once.
  await page.locator("[data-fold-all-roots]").click();
  await until(async () => {
    if ((await page.locator(".explorer-root.is-collapsed").count()) !== 3) {
      throw new Error("collapse all roots did not fold every root");
    }
  });
  await page.locator("[data-fold-all-roots]").click();
  await until(async () => {
    if ((await page.locator(".explorer-root.is-collapsed").count()) !== 0) {
      throw new Error("expand all roots did not restore every root");
    }
  });
  // One switcher entry, not three folder entries.
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  const items = await page.locator(".ws-switcher-item").count();
  if (items !== 1) throw new Error("expected one group entry, got " + items);
  const hint = await page.locator(".ws-switcher-item__folders").first().innerText();
  if (!hint.includes("3 个文件夹")) throw new Error("folder hint missing: " + hint);
  await page.keyboard.press("Escape");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
});

/* ------------------------------------------------------------------ */
/* 2. Per-root headers and cross-root tabs                             */
/* ------------------------------------------------------------------ */
await step("root headers show the folder name, full path on hover and no branch", async () => {
  if ((await page.locator(".explorer-root__branch").count()) !== 0) {
    throw new Error("root headers still show a branch");
  }
  const atlasName = (await rootSection(ATLAS).locator(".explorer-root__name").innerText()).trim();
  if (atlasName !== "atlas") throw new Error("atlas display name: " + atlasName);
  const atlasTitle = await rootSection(ATLAS).locator(".explorer-root__toggle").getAttribute("title");
  if (atlasTitle !== ATLAS) throw new Error("atlas full path title: " + atlasTitle);
  if ((await rootSection(NOTES).locator(".explorer-root__unavailable").count()) !== 0) {
    throw new Error("available non-git root marked unavailable");
  }
});

await step("files from two roots share one tab set", async () => {
  await openFileFromRoot(RESEARCH, ["docs"], "plan.md");
  const tabs = await page.locator(".tabbar__tab").allInnerTexts();
  if (!tabs.some((text) => text.includes("plan.md"))) throw new Error("research tab missing: " + tabs.join(" | "));
  if (!tabs.some((text) => text.includes("README.md"))) throw new Error("atlas tab lost when opening research: " + tabs.join(" | "));
  await page.locator(".md-content h1").first().waitFor({ timeout: 8000 });
  const heading = await page.locator(".md-content h1").first().innerText();
  if (!/plan/i.test(heading)) throw new Error("wrong viewer heading: " + heading);
  // Switch back to the atlas tab: tabs across roots coexist.
  await page.locator(".tabbar__tab", { hasText: "README.md" }).first().click();
  await until(async () => {
    if ((await page.locator(".statusbar__path").first().innerText()).includes("plan.md")) {
      throw new Error("tab switch did not activate the atlas tab");
    }
  });
  await shot(page, { path: ".screenshots/multiroot-tabs-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 3. Quick open indexes every root                                    */
/* ------------------------------------------------------------------ */
await step("quick open finds files from a non-first root and opens them in the group", async () => {
  await page.keyboard.press("Meta+p");
  await page.locator(".quickopen-input").waitFor({ timeout: 4000 });
  await page.locator(".quickopen-input").fill("plan");
  await page.locator(".quickopen-item").first().waitFor({ timeout: 6000 });
  const planItem = page.locator(".quickopen-item", { hasText: "plan.md" }).first();
  await planItem.waitFor({ timeout: 5000 });
  const planDir = await planItem.locator(".quickopen-item-dir").innerText();
  if (!planDir.includes("research")) throw new Error("root prefix missing from quick open: " + planDir);
  const scope = await page.locator(".quickopen-scope").innerText();
  if (!scope.includes(GROUP) || !scope.includes("3 个文件夹")) throw new Error("scope label: " + scope);
  await shot(page, { path: ".screenshots/multiroot-quickopen-ink.png" });
  await page.locator(".quickopen-input").press("Enter");
  await page.locator(".quickopen").waitFor({ state: "detached", timeout: 4000 });
  await until(async () => {
    const tabs = await page.locator(".tabbar__tab").allInnerTexts();
    if (!tabs.some((item) => item.includes("plan.md"))) throw new Error("quick open did not open the tab");
  });
});

await step("the explorer filter covers every root, prefixes hits with the root and opens them", async () => {
  await page.locator(".explorer--multiroot").waitFor({ timeout: 4000 });
  await page.locator('.explorer--multiroot .explorer-actions button[aria-label="筛选文件"]').click();
  const field = page.locator(".explorer-filterbar input");
  await field.waitFor({ timeout: 4000 });
  await field.fill("plan");
  const hit = page.locator(".explorer-flat-row", { hasText: "plan.md" }).first();
  await hit.waitFor({ timeout: 6000 });
  const title = await hit.getAttribute("title");
  if (!title?.startsWith("research/")) throw new Error("filter hit is not root-prefixed: " + title);
  await field.press("Enter");
  await until(async () => {
    const active = await page.locator(".tabbar__tab.is-active").innerText();
    if (!active.includes("plan.md")) throw new Error("filter did not open the hit: " + active);
  });
  await field.press("Escape");
  await field.press("Escape");
  await page.locator(".explorer-filterbar").waitFor({ state: "detached", timeout: 3000 });
  if ((await page.locator(".explorer-root").count()) !== 3) throw new Error("roots did not come back after the filter");
});

await step("an unavailable root explains itself in place and comes back with Check again", async () => {
  // Simulate an unplugged drive for one root; the mock can still open it.
  await page.evaluate(
    "(async () => { const { useAppStore } = await (" + storeImport + ");" +
      " useAppStore.setState((s) => ({ workspaces: s.workspaces.map((w) => w.kind !== 'workspace' ? w : ({ ...w, available: false," +
      " roots: w.roots.map((r) => r.path === " + JSON.stringify(NOTES) + " ? { ...r, available: false } : r) })) })); })()",
  );
  const missing = page.locator('[data-root-missing="' + NOTES + '"]');
  await missing.waitFor({ timeout: 4000 });
  const text = await missing.innerText();
  if (text.includes("重启")) throw new Error("unavailable root still asks for a restart: " + text);
  if (!text.includes("从工作区移除此文件夹") || !text.includes("重新检查")) throw new Error("root notice actions: " + text);
  await missing.locator('[data-action="recheck"]').click();
  await missing.waitFor({ state: "detached", timeout: 6000 });
  await page.locator('.explorer-root[data-root="' + NOTES + '"] .explorer-row').first().waitFor({ timeout: 6000 });
});

/* ------------------------------------------------------------------ */
/* 4. Search fans out across roots and labels the root                 */
/* ------------------------------------------------------------------ */
await step("search merges results from every root with root badges", async () => {
  await page.locator('.activity-rail button[aria-label="搜索"]').click();
  const input = page.locator(".search-panel input").first();
  await input.waitFor({ timeout: 5000 });
  await input.fill("read");
  await page.locator(".search-group").first().waitFor({ timeout: 8000 });
  // Results stream in per root; wait for the list to stop growing.
  await quiet(page, { idleMs: 200 });
  const rootBadges = await page.locator(".search-file-root").allInnerTexts();
  const unique = Array.from(new Set(rootBadges));
  if (!unique.includes("atlas") || !unique.includes("research")) {
    throw new Error("expected atlas + research hits, got: " + unique.join(","));
  }
  const scope = await page.locator(".search-scope").innerText();
  if (!(scope.includes("全部文件夹") || scope.includes("all folders")) || !scope.includes("3 个文件夹")) {
    throw new Error("search scope: " + scope);
  }
  await shot(page, { path: ".screenshots/multiroot-search-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 5. Git aggregates every root into sections                          */
/* ------------------------------------------------------------------ */
await step("git changes renders one section per root with its branch", async () => {
  await page.locator('.activity-rail button[aria-label="变更"]').click();
  await page.locator(".git-root-section").first().waitFor({ timeout: 6000 });
  const count = await page.locator(".git-root-section").count();
  if (count !== 3) throw new Error("expected 3 git root sections, got " + count);
  const names = await page.locator(".git-root-name").allInnerTexts();
  if (names.join("|") !== "atlas|field-notes|research") throw new Error("git sections: " + names.join("|"));
  if ((await page.locator(".git-head__branch").count()) !== 0) {
    throw new Error("multi-root git header still shows a global branch");
  }
  const body = await page.locator(".git-panel").innerText();
  if (!body.includes("feat/lume-v1") || !body.includes("notes-v2")) throw new Error("branch labels missing from per-root sections");
  if (!body.includes("不是 Git 仓库")) throw new Error("non-git root is not labelled honestly");
  if (!body.includes("3 个文件夹")) throw new Error("header folder count missing");
  // One click folds every root section, including root-level files.
  await page.locator('[data-action="toggle-all-dirs"]').click();
  await until(async () => {
    if ((await page.locator(".git-root-body").count()) !== 0) {
      throw new Error("collapse all git changes left root bodies visible");
    }
  });
  await page.locator('[data-action="toggle-all-dirs"]').click();
  await until(async () => {
    if ((await page.locator(".git-root-body").count()) !== 3) {
      throw new Error("expand all git changes did not restore root bodies");
    }
  });
  await shot(page, { path: ".screenshots/multiroot-git-ink.png" });
});

// Amend belongs to one repository's HEAD. Arming it for one root and then
// switching the commit root must drop the session: otherwise the next click
// rewrites the other root's tip with the first root's message.
await step("switching the commit root disarms amend instead of amending another root", async () => {
  const amendButton = page.locator('[data-action="amend"]');
  const input = page.locator(".git-commit-box__input");
  await amendButton.click();
  await until(async () => {
    if ((await amendButton.getAttribute("aria-pressed")) !== "true") throw new Error("amend did not arm");
    if ((await input.inputValue()).length === 0) throw new Error("HEAD message did not fill the box");
  });
  const firstRoot = await page.locator(".git-root-chip.is-active").getAttribute("data-root-path");
  const other = firstRoot === "/Users/demo/atlas" ? "/Users/demo/research" : "/Users/demo/atlas";
  await page.locator('.git-root-chip[data-root-path="' + other + '"]').click();
  await until(async () => {
    const active = await page.locator(".git-root-chip.is-active").getAttribute("data-root-path");
    if (active !== other) throw new Error("commit root did not switch: " + active);
    if ((await amendButton.getAttribute("aria-pressed")) !== "false") throw new Error("amend stayed armed across roots");
    if ((await input.inputValue()) !== "") throw new Error("the previous root's message stayed in the box");
    if ((await page.locator("[data-amend-chip]").count()) !== 0) throw new Error("amend chip stayed across roots");
  });
  // Switching back and arming again reads the newly selected root's HEAD.
  await page.locator('.git-root-chip[data-root-path="' + firstRoot + '"]').click();
  await until(async () => {
    const active = await page.locator(".git-root-chip.is-active").getAttribute("data-root-path");
    if (active !== firstRoot) throw new Error("commit root did not switch back: " + active);
  });
  await amendButton.click();
  await until(async () => {
    if ((await amendButton.getAttribute("aria-pressed")) !== "true") throw new Error("amend did not re-arm");
    if ((await input.inputValue()).length === 0) throw new Error("HEAD message did not refill");
  });
  await amendButton.click();
  await until(async () => {
    if ((await amendButton.getAttribute("aria-pressed")) !== "false") throw new Error("amend did not disarm");
  });
});

await step("git history can be scoped to a chosen root", async () => {
  await page.locator(".git-tabs button", { hasText: "历史" }).click();
  await page.locator(".git-root-chip").first().waitFor({ timeout: 6000 });
  const chips = await page.locator(".git-root-chip").allInnerTexts();
  if (chips.length !== 2) throw new Error("expected two git roots in history selector: " + chips.join(","));
  await page.locator(".git-root-chip", { hasText: "research" }).click();
  await until(async () => {
    const active = await page.locator(".git-root-chip.is-active").innerText();
    if (!active.includes("research")) throw new Error("history root did not switch: " + active);
  });
  await page.locator(".git-commit").first().waitFor({ timeout: 5000 });
});

/* ------------------------------------------------------------------ */
/* 6. Watcher event from a non-first root refreshes the group          */
/* ------------------------------------------------------------------ */
await step("a filesystem change in one root refreshes the group tab and notice", async () => {
  await page.evaluate(() => {
    // Another program saved the file (a batch for the version the tab read is ignored).
    window.__lumeMockTouch?.("/Users/demo/research/docs/plan.md");
    window.dispatchEvent(
      new CustomEvent("lume:fs-change", {
        detail: { workspace: "/Users/demo/research", paths: ["docs/plan.md"], kind: "modified" },
      }),
    );
  });
  await waitToast("文件已更新");
  await shot(page, { path: ".screenshots/multiroot-watch-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 7. Hydration: group, roots and tabs restore on relaunch             */
/* ------------------------------------------------------------------ */
await step("group id, roots and cross-root tabs survive a relaunch", async () => {
  await persisted(page); // the session is persisted on a debounce timer
  await gotoApp(page, base + "/?theme=ink&lang=zh");
  // The saved sidebar view is Search; bring the files pane back to inspect roots.
  await page.locator('.activity-rail button[aria-label="文件"]').click();
  await page.locator(".explorer-root").first().waitFor({ timeout: 12000 });
  const sections = await rootSections();
  if (sections !== 3) throw new Error("roots not restored: " + sections);
  if ((await activeWorkspaceName()) !== GROUP) throw new Error("group id not restored");
  const tabs = await page.locator(".tabbar__tab").allInnerTexts();
  if (!tabs.some((t) => t.includes("README.md")) || !tabs.some((t) => t.includes("plan.md"))) {
    throw new Error("cross-root tabs not restored: " + tabs.join(" | "));
  }
  await page.locator(".md-content h1").first().waitFor({ timeout: 8000 });
  // Collapse the first root so the screenshot shows all three root headers.
  await rootSection(ATLAS).locator(".explorer-root__toggle").click();
  await frames(page);
  await shot(page, { path: ".screenshots/multiroot-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 8. Paper theme, same tree                                          */
/* ------------------------------------------------------------------ */
await step("multi-root tree and badges render in paper theme", async () => {
  await cycleTheme();
  await cycleTheme();
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "paper") throw new Error("theme=" + theme);
  await shot(page, { path: ".screenshots/multiroot-paper.png" });
  // leave the UI in ink for the remaining checks
  await cycleTheme();
  await cycleTheme();
});

/* ------------------------------------------------------------------ */
/* 9. Reopening the same spec reuses the group                         */
/* ------------------------------------------------------------------ */
await step("reopening the same workspace file reuses the group", async () => {
  await clearToasts();
  await setMockOpen(undefined);
  await menu("open-workspace-file");
  await waitToast("已打开工作区");
  if ((await activeWorkspaceName()) !== GROUP) throw new Error("group was not reused");
  const sections = await rootSections();
  if (sections !== 3) throw new Error("root count changed on reuse: " + sections);
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  const items = await page.locator(".ws-switcher-item").count();
  if (items !== 1) throw new Error("duplicate group entries: " + items);
  await page.keyboard.press("Escape");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
});

/* ------------------------------------------------------------------ */
/* 10. Removing the group closes every root                           */
/* ------------------------------------------------------------------ */
await step("removing the group returns to the empty welcome state", async () => {
  page.on("dialog", (dialog) => dialog.accept());
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  await page.locator(".ws-switcher-item__remove").first().click();
  await page.locator(".welcome-screen").waitFor({ timeout: 6000 });
  const roots = await page.locator(".explorer-root").count();
  if (roots !== 0) throw new Error("tree roots survived removal: " + roots);
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  const empty = await page.locator(".ws-switcher-pop__empty").count();
  if (empty !== 1) throw new Error("removed group still listed");
  await page.keyboard.press("Escape");
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 10) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

harness.finish();
