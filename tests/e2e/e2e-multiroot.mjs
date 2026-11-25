// Multi-root workspace (task-28) browser coverage.
//
// Drives the real store through the browser mock: open a 3-root
// `.code-workspace` through the native-menu seam, then exercise the unified
// tree, tabs, quick open, search, git sections, watchers, hydration and paper
// theme. Screenshots land in .screenshots/multiroot-*.png.
import { baseUrl, frames, getBrowser, quiet, shot, until } from "./harness.mjs";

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

await page.goto(base + "/?scene=docs&theme=ink&lang=zh", { waitUntil: "networkidle" });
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
  if (!(scope.includes("全部根") || scope.includes("all roots")) || !scope.includes("3 个文件夹")) {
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
  await page.waitForTimeout(1200); // the session is persisted on a debounce timer
  await page.goto(base + "/?theme=ink&lang=zh", { waitUntil: "networkidle" });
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
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
