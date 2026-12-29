// Open entries (task-26) browser coverage.
//
// Covers the three VS Code-style entries end to end through the browser mock:
//   ⌘⇧O Open File…  → standalone file workspace + single-file sidebar card
//   ⌘⌥O Open Workspace File… → .code-workspace folders opened as workspace entries
//   ⌘O  Open Folder… (existing, unchanged)
// The native macOS menu is not available in Chromium, so App.tsx exposes the
// same handler on a `lume:menu` CustomEvent. Dialog/spec results are overridden
// through `window.__lumeMockOpen` (the browser-only seam in src/lib/ipc.ts).
import { baseUrl, frames, getBrowser, quiet, shot, until, gotoApp, persisted, storeImport } from "./harness.mjs";

const base = baseUrl;
const results = [];
const errors = [];
const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
// Actions must never hang the suite: a missing control should fail a step fast.
page.setDefaultTimeout(8000);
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

async function clearToasts() {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const close = page.locator(".app-toast__close").first();
    if ((await close.count()) === 0) return;
    await close.click().catch(() => undefined);
    await frames(page);
  }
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

async function waitToast(fragment, timeout = 5000) {
  await page.waitForFunction(
    (needle) =>
      Array.from(document.querySelectorAll(".app-toast__text")).some((node) =>
        (node.textContent ?? "").includes(needle),
      ),
    fragment,
    { timeout },
  );
}

async function activeWorkspaceName() {
  await page.locator(".ws-switcher").waitFor({ timeout: 4000 });
  const text = await page.locator(".ws-switcher__name").innerText();
  return text.trim();
}

async function workspaceCount() {
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  const count = await page.locator(".ws-switcher-item").count();
  await page.keyboard.press("Escape");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
  return count;
}

async function openStandaloneFromSwitcher() {
  const name = "architecture.md";
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  const item = page.locator(".ws-switcher-item", { hasText: name }).first();
  await item.waitFor({ timeout: 3000 });
  await item.click();
  await quiet(page, { idleMs: 150 });
}

await gotoApp(page, base + "/?scene=docs&theme=ink&lang=zh");
await page.locator(".md-scroll").first().waitFor({ timeout: 15000 });
await quiet(page);

await step("workspace switcher search filters by name/path and clears on close", async () => {
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  await page.locator(".ws-switcher").click();
  const input = page.locator(".ws-switcher-pop__input");
  await input.waitFor();
  check(await input.evaluate((element) => document.activeElement === element), "search input is not focused");
  await input.fill("field-notes");
  await until(async () => {
    const ids = await page.locator(".ws-switcher-item").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-workspace-id")));
    check(ids.length === 1 && ids[0] === "/Users/demo/field-notes", "field-notes search: " + JSON.stringify(ids));
  });
  await input.fill("no-such-workspace-xyz");
  await until(async () => {
    const empty = await page.locator(".ws-switcher-pop__empty").innerText();
    check(empty.includes("没有匹配") || empty.includes("No matching"), "empty state: " + empty);
  });
  await input.fill("atlas");
  await until(async () => {
    const count = await page.locator(".ws-switcher-item").count();
    check(count >= 1, "atlas search returned no rows");
  });
  await page.keyboard.press("Enter");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop__input").waitFor();
  check((await page.locator(".ws-switcher-pop__input").inputValue()) === "", "search query survived close");
  await page.keyboard.press("Escape");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
});

/* ------------------------------------------------------------------ */
/* 1. Command palette entries and shortcut labels                      */
/* ------------------------------------------------------------------ */
await step("palette lists Open File and Open Workspace File with their accelerators", async () => {
  await page.keyboard.press("Meta+k");
  await page.locator(".palette__input").waitFor({ timeout: 4000 });
  await page.locator(".palette__input").fill("打开");
  await page.locator(".palette", { hasText: "打开文件…" }).first().waitFor({ timeout: 3000 }).catch(() => {});
  await quiet(page, { idleMs: 100 });
  const text = await page.locator(".palette").innerText();
  if (!text.includes("打开文件…")) throw new Error("missing Open File command");
  if (!text.includes("打开工作区文件…")) throw new Error("missing Open Workspace File command");
  if (!text.includes("⌘⇧O")) throw new Error("missing ⌘⇧O label");
  if (!text.includes("⌘⌥O")) throw new Error("missing ⌘⌥O label");
  await shot(page, { path: ".screenshots/open-palette-ink.png" });
  await page.keyboard.press("Escape");
  await page.locator(".palette").waitFor({ state: "detached", timeout: 3000 });
});

/* ------------------------------------------------------------------ */
/* 2. ⌘⇧O opens a standalone file                                      */
/* ------------------------------------------------------------------ */
await step("⌘⇧O opens a standalone file card and its tab", async () => {
  await page.keyboard.press("Meta+Shift+O");
  await page.locator(".explorer-filecard").waitFor({ timeout: 6000 });
  const card = await page.locator(".explorer-filecard").innerText();
  if (!card.includes("architecture.md")) throw new Error("card name missing: " + card.slice(0, 120));
  if (!card.includes("~/atlas/docs")) throw new Error("card parent path missing: " + card.slice(0, 160));
  if (!card.includes("单文件")) throw new Error("card kind badge missing");
  if ((await page.locator(".explorer-actions").count()) !== 0) {
    throw new Error("folder header actions are still visible in file mode");
  }
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "architecture.md" }).first().waitFor({ timeout: 5000 });
  await page.locator(".md-content h1").first().waitFor({ timeout: 8000 });
  const heading = await page.locator(".md-content h1").first().innerText();
  if (!/Architecture/i.test(heading)) throw new Error("unexpected markdown heading: " + heading);
  if ((await activeWorkspaceName()) !== "architecture.md") throw new Error("workspace chip not switched");
  await shot(page, { path: ".screenshots/open-file-sidebar-ink.png" });
});

await step("standalone card keeps the Apple-like light theme too", async () => {
  // ink → slate → paper. Two presses keep the existing global shortcut contract.
  await cycleTheme();
  await cycleTheme();
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "paper") throw new Error("theme=" + theme);
  await shot(page, { path: ".screenshots/open-file-sidebar-paper.png" });
  await cycleTheme();
  await cycleTheme();
});

/* ------------------------------------------------------------------ */
/* 3. Git/search panes are honest in file mode                         */
/* ------------------------------------------------------------------ */
await step("git and search panes show a folder-workspace hint in file mode", async () => {
  await page.locator('.activity-rail button[aria-label="变更"]').click();
  await page.locator(".lm-empty__title", { hasText: "需要文件夹工作区" }).waitFor({ timeout: 4000 });
  await page.locator('.activity-rail button[aria-label="搜索"]').click();
  await page.locator(".lm-empty__title", { hasText: "需要文件夹工作区" }).waitFor({ timeout: 4000 });
  await page.locator(".lm-empty__action button", { hasText: "显示文件" }).click();
  await page.locator(".explorer-filecard").waitFor({ timeout: 4000 });
});

/* ------------------------------------------------------------------ */
/* 4. Native menu event: Open File… (and reuse of an existing entry)   */
/* ------------------------------------------------------------------ */
await step("native menu event opens a file and re-running it reuses the entry", async () => {
  await setMockOpen({ file: "/Users/demo/atlas/CHANGELOG.md" });
  const before = await workspaceCount();
  await menu("open-file");
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "CHANGELOG.md" }).first().waitFor({ timeout: 6000 });
  if ((await activeWorkspaceName()) !== "CHANGELOG.md") throw new Error("menu open-file did not switch workspace");
  const after = await workspaceCount();
  if (after !== before + 1) throw new Error("workspace count " + before + " -> " + after);
  await menu("open-file");
  // Absence check: let the (mock) dialog resolve and any new workspace render.
  await quiet(page, { idleMs: 250 });
  const again = await workspaceCount();
  if (again !== after) throw new Error("reopening the same file duplicated its workspace: " + after + " -> " + again);
});

/* ------------------------------------------------------------------ */
/* 5. Cancelled dialog must be a no-op                                 */
/* ------------------------------------------------------------------ */
await step("a cancelled file dialog changes nothing", async () => {
  await setMockOpen({ file: null });
  const before = await workspaceCount();
  await menu("open-file");
  // Absence check: let the cancelled (mock) dialog resolve before looking.
  await quiet(page, { idleMs: 250 });
  const after = await workspaceCount();
  if (after !== before) throw new Error("cancelled dialog changed workspaces: " + before + " -> " + after);
  if ((await page.locator(".app-toast").count()) !== 0) throw new Error("cancelled dialog raised a toast");
});

/* ------------------------------------------------------------------ */
/* 6. Native menu event: Open Workspace File…                          */
/* ------------------------------------------------------------------ */
await step("menu Open Workspace File creates ONE multi-root group and reports skips", async () => {
  await setMockOpen({
    workspaceSpec: {
      folders: [
        { path: "/Users/demo/atlas", name: "atlas" },
        { path: "/Users/demo/atlas/docs", name: "docs" },
        { path: "/Users/demo/atlas", name: "atlas" },
      ],
      skipped: 1,
    },
  });
  await clearToasts();
  const before = await workspaceCount();
  await menu("open-workspace-file");
  await waitToast("已打开工作区");
  const toast = await page.locator(".app-toast__text").first().innerText();
  if (!toast.includes("包含 2 个文件夹")) throw new Error("duplicate roots were not deduped: " + toast);
  if (!toast.includes("跳过 1 个不可用路径")) throw new Error("skip count missing: " + toast);
  // The group is titled with the spec's display name (extension stripped,
  // "honest multi-root titles"); the spec path itself is the subtitle.
  if ((await activeWorkspaceName()) !== "lume") {
    throw new Error("multi-root group was not activated");
  }
  const after = await workspaceCount();
  // Opening a workspace file never adds one entry per folder; it replaces the
  // plain folder workspace it absorbed and adds a single group.
  if (after > before + 1) throw new Error("folders were added as separate entries: " + before + " -> " + after);
  if (after < before - 1) throw new Error("too many workspaces were absorbed: " + before + " -> " + after);
  await shot(page, { path: ".screenshots/open-workspace-toast-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 7. Shortcut: ⌘⌥O                                                    */
/* ------------------------------------------------------------------ */
await step("⌘⌥O reopens the same workspace file as one group without duplicating roots", async () => {
  await setMockOpen(undefined);
  await clearToasts();
  await page.keyboard.press("Meta+Alt+O");
  await waitToast("已打开工作区");
  const text = await page.locator(".app-toast__text").first().innerText();
  if (!text.includes("包含 3 个文件夹")) throw new Error("expected three roots: " + text);
  if (text.includes("跳过")) throw new Error("unexpected skip warning: " + text);
  if ((await activeWorkspaceName()) !== "lume") {
    throw new Error("reopened spec did not activate the existing group");
  }
  // The group is listed once, with a folder-count hint; its subtitle is the
  // .code-workspace path.
  await page.locator(".ws-switcher").click();
  await page.locator(".ws-switcher-pop").waitFor({ timeout: 3000 });
  const groupItems = page.locator(".ws-switcher-item__path", { hasText: "lume.code-workspace" });
  if ((await groupItems.count()) !== 1) throw new Error("workspace group is listed more than once");
  const groupText = await groupItems.first().locator("xpath=../..").innerText();
  if (!groupText.includes("3 个文件夹")) throw new Error("folder hint missing: " + groupText);
  await page.keyboard.press("Escape");
  await page.locator(".ws-switcher-pop").waitFor({ state: "detached", timeout: 3000 });
});

/* ------------------------------------------------------------------ */
/* 8. Command palette executes Open File…                              */
/* ------------------------------------------------------------------ */
await step("command palette executes Open File… (cancel path)", async () => {
  await setMockOpen({ file: null });
  const before = await workspaceCount();
  await page.keyboard.press("Meta+k");
  await page.locator(".palette__input").waitFor({ timeout: 4000 });
  await page.locator(".palette__input").fill("打开文件");
  await page.locator('.palette__item', { hasText: "打开文件…" }).first().click();
  // Absence check: let the cancelled (mock) dialog resolve before looking.
  await quiet(page, { idleMs: 250 });
  const after = await workspaceCount();
  if (after !== before) throw new Error("palette open-file (cancelled) changed workspaces");
});

/* ------------------------------------------------------------------ */
/* 9. Persist + hydrate the standalone workspace and its tab           */
/* ------------------------------------------------------------------ */
await step("standalone workspace and its tab survive a relaunch", async () => {
  await setMockOpen(undefined);
  await openStandaloneFromSwitcher();
  await page.locator(".explorer-filecard").waitFor({ timeout: 4000 });
  await persisted(page); // debounced persist (700 ms)
  await gotoApp(page, base + "/?theme=ink&lang=zh");
  await page.locator(".explorer-filecard").waitFor({ timeout: 10000 });
  if ((await activeWorkspaceName()) !== "architecture.md") throw new Error("standalone workspace was not restored");
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "architecture.md" }).first().waitFor({ timeout: 6000 });
  await page.locator(".md-content h1").first().waitFor({ timeout: 8000 });
  const heading = await page.locator(".md-content h1").first().innerText();
  if (!/Architecture/i.test(heading)) throw new Error("restored tab is not the opened file: " + heading);
  await shot(page, { path: ".screenshots/open-file-sidebar-restored.png" });
});

/* ------------------------------------------------------------------ */
/* 10. Card action: open the parent folder as a normal workspace       */
/* ------------------------------------------------------------------ */
await step("card action opens the parent folder as a folder workspace", async () => {
  await page.locator(".explorer-filecard button", { hasText: "打开所在文件夹" }).click();
  await page.locator(".explorer-row").first().waitFor({ timeout: 6000 });
  if ((await page.locator(".explorer-filecard").count()) !== 0) throw new Error("file card still visible");
  if ((await page.locator(".explorer-actions").count()) === 0) throw new Error("folder header actions missing");
  if ((await activeWorkspaceName()) !== "docs") throw new Error("parent folder was not activated");
});

/* ------------------------------------------------------------------ */
/* 11. Welcome: every open entry, a short recent list, per-row remove   */
/* ------------------------------------------------------------------ */
await step("welcome offers all three open entries, shows 8 recent, expands to all and removes one", async () => {
  await gotoApp(page, base + "/?scene=welcome&theme=ink&lang=zh");
  await page.locator(".welcome-screen").waitFor({ timeout: 6000 });
  for (const action of ["open-file", "open-workspace-file"]) {
    if ((await page.locator('.welcome-actions [data-action="' + action + '"]').count()) !== 1) {
      throw new Error("welcome misses the " + action + " entry");
    }
  }
  await page.evaluate(
    "(async () => { const { useAppStore } = await (" + storeImport + ");" +
      " const now = Date.now();" +
      " const extra = Array.from({ length: 10 }, (_, i) => ({ id: '/Users/demo/recent-' + i, path: '/Users/demo/recent-' + i," +
      " name: 'recent-' + i, kind: 'folder', isGit: false, gitBranch: null, gitRoot: null, ignore: [], addedAt: now," +
      " lastOpenedAt: now + 100 - i, available: true }));" +
      " useAppStore.setState({ workspaces: [...useAppStore.getState().workspaces, ...extra] }); })()",
  );
  const rows = page.locator(".welcome-recent-row");
  await until(async () => {
    if ((await rows.count()) !== 8) throw new Error("expected 8 recent rows, got " + (await rows.count()));
  });
  const total = await page.evaluate(
    "(async () => { const { useAppStore } = await (" + storeImport + "); return useAppStore.getState().workspaces.length; })()",
  );
  const more = page.locator(".welcome-recent-more");
  if (!(await more.innerText()).includes("显示全部 " + total + " 个")) throw new Error("show-all label: " + (await more.innerText()));
  await more.click();
  await until(async () => {
    if ((await rows.count()) !== total) throw new Error("show all lists " + (await rows.count()) + " of " + total);
  });
  const row = page.locator('.welcome-recent-row[data-workspace-id="/Users/demo/recent-0"]');
  await row.hover();
  const confirmed = new Promise((resolve) => {
    page.once("dialog", (dialog) => {
      resolve(dialog.message());
      void dialog.accept();
    });
  });
  await row.locator(".welcome-recent-row__remove").click();
  if (!String(await confirmed).includes("磁盘上的文件不会被改动")) throw new Error("remove did not confirm");
  await row.waitFor({ state: "detached", timeout: 4000 });
  if ((await rows.count()) !== total - 1) throw new Error("remove left " + (await rows.count()) + " rows");
  await shot(page, { path: ".screenshots/welcome-recent-ink.png" });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 10) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
