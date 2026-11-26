// File comparison (task-40) — browser mock coverage.
//
// VS Code-style "Select for Compare" / "Compare with Selected" for arbitrary
// files: explorer context menu, selected-row indicator, the file-diff tab, the
// read-only FileCompareViewer (split/unified, swap, prev/next), multi-root
// groups, persistence across reload, binary and unreadable-file states, plus
// ink/linen screenshots.
//
// Run with the shared dev server: node tests/e2e/e2e-file-compare.mjs
import { animationsDone, baseUrl, frames, getBrowser, quiet, shot, gotoApp, resetApp, persisted, until } from "./harness.mjs";

const base = baseUrl;
const results = [];
const errors = [];

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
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
    await shot(page, { path: ".screenshots/file-compare-fail.png" }).catch(() => undefined);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function goto(path) {
  await gotoApp(page, base + path);
}

/** Clear the mock overlays, then hydrate a deterministic scene. */
async function reset(scene = "docs", theme = "ink") {
  await resetApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=zh", () => sessionStorage.clear());
  await page.locator("[data-rel]").first().waitFor();
  // Tree rows play a short entrance stagger; right-clicking mid-reveal can land
  // on the neighbouring row, so let the stagger finish.
  await animationsDone(page);
  await quiet(page, { idleMs: 150 });
}

const row = (rel) => page.locator('[data-rel="' + rel + '"]').first();
const menuItem = (label) => page.getByRole("menuitem", { name: label, exact: true });
const compareView = () => page.locator(".file-compare");
const compareTab = () => page.locator('.tabbar__tab:has-text("↔")').first();

async function openContextMenu(rel) {
  const target = row(rel);
  await target.waitFor();
  await target.scrollIntoViewIfNeeded();
  await frames(page);
  await target.click({ button: "right" });
  await page.locator(".lm-menu").waitFor();
}

async function menuLabels() {
  return page.locator(".lm-menu .lm-menu__label").allInnerTexts();
}

async function closeMenu() {
  await page.keyboard.press("Escape");
  await page.locator(".lm-menu").waitFor({ state: "detached" });
}

async function selectForCompare(rel) {
  await openContextMenu(rel);
  await menuItem("选择以进行比较").click();
  await page.locator(".lm-menu").waitFor({ state: "detached" });
}

async function compareWith(fromRel, label) {
  await openContextMenu(fromRel);
  await menuItem(label).click();
  await compareView().waitFor();
  await page.locator(".file-compare .diff-surface, .file-compare .lm-empty").first().waitFor();
}

async function headerNames() {
  return page.locator(".file-compare__name").allInnerTexts();
}

async function headerTitles() {
  return page.locator(".file-compare__file").evaluateAll((nodes) => nodes.map((node) => node.title));
}

async function navCount() {
  return page.locator(".file-compare .diff-nav__count").innerText();
}

/* ------------------------------------------------------------------ */
/* 0. Baseline: context-menu labels on a file and a folder            */
/* ------------------------------------------------------------------ */
await reset();

await step("file context menu offers Select for Compare, folders do not", async () => {
  await openContextMenu("README.md");
  const labels = await menuLabels();
  assert(labels.includes("选择以进行比较"), "missing Select for Compare: " + labels.join(" | "));
  assert(!labels.includes("清除比较选择"), "clear must not show before selecting");
  assert(!labels.some((label) => label.startsWith("与“")), "Compare with must not show before selecting");
  await shot(page, { path: ".screenshots/file-compare-menu-ink.png" });
  await closeMenu();

  await openContextMenu("docs");
  const folderLabels = await menuLabels();
  assert(
    !folderLabels.includes("选择以进行比较"),
    "directories must never expose comparison actions: " + folderLabels.join(" | "),
  );
  await closeMenu();
});

/* ------------------------------------------------------------------ */
/* 1. Selection indicator + Compare with Selected                     */
/* ------------------------------------------------------------------ */
await step("Select for Compare marks the row without changing the active tab", async () => {
  const before = await page.locator(".tabbar__label").allInnerTexts();
  await selectForCompare("README.md");
  const marked = await row("README.md").evaluate((el) =>
    el.classList.contains("is-compare-selected"),
  );
  assert(marked, "row is not marked as compare-selected");
  assert(
    (await row("README.md").locator(".explorer-compare-mark").count()) === 1,
    "compare indicator icon missing",
  );
  const after = await page.locator(".tabbar__label").allInnerTexts();
  assert(JSON.stringify(before) === JSON.stringify(after), "selecting must not change tabs");
  await shot(page, { path: ".screenshots/file-compare-selected-ink.png" });
});

await step("Compare with “README.md” opens a file-diff tab for a different file", async () => {
  await openContextMenu("docs/architecture.md");
  const labels = await menuLabels();
  assert(labels.includes("与“README.md”比较"), "missing compare-with item: " + labels.join(" | "));
  await menuItem("与“README.md”比较").click();
  await compareView().waitFor();

  const labelsAfter = await page.locator(".tabbar__label").allInnerTexts();
  assert(
    labelsAfter.some((label) => label.includes("README.md") && label.includes("architecture.md")),
    "compare tab label missing: " + labelsAfter.join(" | "),
  );
  assert(
    (await page.locator(".explorer-row.is-compare-selected").count()) === 0,
    "selection should clear once the comparison opens",
  );
  assert(
    (await page.locator(".tabbar__dirty").count()) === 0,
    "compare tab must never be dirty",
  );

  const tabTitle = await compareTab().getAttribute("title");
  assert(
    tabTitle.includes("/Users/demo/atlas/README.md") &&
      tabTitle.includes("/Users/demo/atlas/docs/architecture.md"),
    "tab tooltip must contain both absolute paths: " + tabTitle,
  );
});

await step("header shows both names, paths, stats and change navigation", async () => {
  await page.locator(".file-compare .diff-surface").waitFor();
  const names = await headerNames();
  assert(JSON.stringify(names) === JSON.stringify(["README.md", "architecture.md"]), "names=" + names.join(","));
  const titles = await headerTitles();
  assert(
    JSON.stringify(titles) ===
      JSON.stringify(["/Users/demo/atlas/README.md", "/Users/demo/atlas/docs/architecture.md"]),
    "titles=" + titles.join(","),
  );
  const stats = await page.locator(".file-compare .diff-stats").innerText();
  // Deletions use U+2212 MINUS SIGN in both locales.
  assert(/\+\d+/.test(stats) && /[-\u2212]\d+/.test(stats), "stats missing: " + stats);
  const count = await navCount();
  assert(/^0\/\d+$/.test(count) || /^1\/\d+$/.test(count), "unexpected nav count: " + count);
  await shot(page, { path: ".screenshots/file-compare-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 2. Split / unified, swap, prev/next                                */
/* ------------------------------------------------------------------ */
await step("split and unified modes both render the merge surface", async () => {
  assert(
    (await page.locator('.file-compare .diff-surface[data-mode="split"]').count()) === 1,
    "initial mode is not split",
  );
  await page.locator('.file-compare .lm-segmented__item:has-text("统一")').click();
  await page.locator('.file-compare .diff-surface[data-mode="unified"]').waitFor();
  await shot(page, { path: ".screenshots/file-compare-unified-ink.png" });
  await page.locator('.file-compare .lm-segmented__item:has-text("分栏")').click();
  await page.locator('.file-compare .diff-surface[data-mode="split"]').waitFor();
});

await step("swap flips the two sides without changing the tab identity", async () => {
  const tabBefore = await compareTab().getAttribute("data-tab-id");
  const before = await headerNames();
  await page.locator('.file-compare button[aria-label="交换左右"]').click();
  const after = await headerNames();
  assert(
    JSON.stringify(after) === JSON.stringify([before[1], before[0]]),
    "swap did not flip header order: " + after.join(","),
  );
  await page.locator(".file-compare .diff-surface").waitFor();
  await page.locator('.file-compare button[aria-label="交换左右"]').click();
  const restored = await headerNames();
  assert(JSON.stringify(restored) === JSON.stringify(before), "second swap did not restore order");
  assert(
    (await compareTab().getAttribute("data-tab-id")) === tabBefore,
    "swap must not create a second tab",
  );
});

await step("change navigation reaches the last chunk and disables at the ends", async () => {
  const before = await navCount();
  await page.locator('.file-compare button[aria-label="下一处变更"]').click();
  const after = await navCount();
  assert(before !== after, "next change did not move the counter: " + before);
  assert(/^1\//.test(after), "expected 1/N after one next: " + after);
  const total = Number(after.split("/")[1]);
  if (total === 1) {
    assert(
      await page.locator('.file-compare button[aria-label="上一处变更"]').isDisabled(),
      "prev should be disabled at the first chunk",
    );
    assert(
      await page.locator('.file-compare button[aria-label="下一处变更"]').isDisabled(),
      "next should be disabled at the last chunk",
    );
  }
});

/* ------------------------------------------------------------------ */
/* 3. Clear selection, workspace switch cleanup                       */
/* ------------------------------------------------------------------ */
await step("same file offers Clear Compare Selection and clears the indicator", async () => {
  await selectForCompare("CHANGELOG.md");
  assert(
    (await row("CHANGELOG.md").evaluate((el) => el.classList.contains("is-compare-selected"))),
    "second file was not selected",
  );
  await openContextMenu("CHANGELOG.md");
  const labels = await menuLabels();
  assert(labels.includes("清除比较选择"), "missing clear item: " + labels.join(" | "));
  await menuItem("清除比较选择").click();
  await page.locator(".lm-menu").waitFor({ state: "detached" });
  assert(
    (await page.locator(".explorer-row.is-compare-selected").count()) === 0,
    "selection indicator survived Clear",
  );
});

await step("switching workspace clears the pending comparison", async () => {
  await selectForCompare("CHANGELOG.md");
  assert((await page.locator(".explorer-row.is-compare-selected").count()) === 1, "selection setup failed");
  await page.locator("button.ws-switcher").click();
  await page.locator('.ws-switcher-item[data-workspace-id="/Users/demo/field-notes"]').click();
  await page.locator('[data-rel="README.md"]').first().waitFor();
  await page.locator("button.ws-switcher").click();
  await page.locator('.ws-switcher-item[data-workspace-id="/Users/demo/atlas"]').click();
  await page.locator('[data-rel="CHANGELOG.md"]').first().waitFor();
  assert(
    (await page.locator(".explorer-row.is-compare-selected").count()) === 0,
    "selection must be cleared when the workspace changes",
  );
});

/* ------------------------------------------------------------------ */
/* 4. Persistence: file-diff tab survives a reload                    */
/* ------------------------------------------------------------------ */
await step("file-diff tab hydrates after a reload (saved session)", async () => {
  await persisted(page); // the session is persisted on a 700 ms debounce
  await goto("/");
  await compareView().waitFor();
  await page.locator(".file-compare .diff-surface").waitFor();
  const labels = await page.locator(".tabbar__label").allInnerTexts();
  assert(
    labels.some((label) => label.includes("README.md") && label.includes("architecture.md")),
    "restored tabs missing the comparison: " + labels.join(" | "),
  );
  const names = await headerNames();
  assert(JSON.stringify(names) === JSON.stringify(["README.md", "architecture.md"]), "restored names=" + names.join(","));
});

await step("multi-chunk comparison enables prev/next across several changes", async () => {
  await goto("/?scene=compare&theme=ink&lang=zh");
  await compareView().waitFor();
  await page.locator(".file-compare .diff-surface").waitFor();
  // The surface mounts before the diff is computed; the counter then reads 0/0.
  const start = await until(async () => {
    const value = await navCount();
    assert(Number(value.split("/")[1]) >= 2, "fixture should produce at least two change chunks, got " + value);
    return value;
  });
  const total = Number(start.split("/")[1]);
  assert(start === "0/" + total, "expected 0/N before navigating: " + start);

  const next = page.locator('.file-compare button[aria-label="下一处变更"]');
  const prev = page.locator('.file-compare button[aria-label="上一处变更"]');
  assert(await next.isEnabled(), "next should start enabled");
  assert(await prev.isDisabled(), "prev should start disabled");

  await next.click();
  assert((await navCount()) === "1/" + total, "first next should be 1/N");
  // The first change is the boundary: prev is disabled there, next is enabled.
  assert(await prev.isDisabled(), "prev should be disabled on the first change");
  await next.click();
  assert((await navCount()) === "2/" + total, "second next should be 2/N");
  assert(await prev.isEnabled(), "prev should enable on the second change");
  await prev.click();
  assert((await navCount()) === "1/" + total, "prev should return to 1/N");
  await shot(page, { path: ".screenshots/file-compare-nav-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 5. Multi-root: select in one root, compare against another root    */
/* ------------------------------------------------------------------ */
await step("multi-root comparison works across two roots of one group", async () => {
  await reset("multiroot");
  await page.locator(".explorer-root").first().waitFor();
  await selectForCompare("README.md");
  const marked = row("README.md").evaluate((el) => el.classList.contains("is-compare-selected"));
  assert(await marked, "multi-root selection indicator missing");
  await openContextMenu("docs/plan.md");
  const labels = await menuLabels();
  assert(labels.includes("与“README.md”比较"), "multi-root compare item missing: " + labels.join(" | "));
  await menuItem("与“README.md”比较").click();
  await compareView().waitFor();
  await page.locator(".file-compare .diff-surface").waitFor();
  const names = await headerNames();
  assert(JSON.stringify(names) === JSON.stringify(["README.md", "plan.md"]), "multi-root names=" + names.join(","));
  const titles = await headerTitles();
  assert(
    titles[0] === "/Users/demo/atlas/README.md" && titles[1] === "/Users/demo/research/docs/plan.md",
    "multi-root paths=" + titles.join(","),
  );
  const tabTitle = await compareTab().getAttribute("title");
  assert(
    tabTitle.includes("/Users/demo/atlas/README.md") &&
      tabTitle.includes("/Users/demo/research/docs/plan.md"),
    "multi-root tooltip=" + tabTitle,
  );
  await shot(page, { path: ".screenshots/file-compare-multiroot-ink.png" });
});

/* ------------------------------------------------------------------ */
/* 6. Binary + unreadable files do not crash the viewer               */
/* ------------------------------------------------------------------ */
await step("binary side shows a clear empty state instead of a diff", async () => {
  await reset();
  await selectForCompare("README.md");
  await compareWith("documents/lume-overview.pdf", "与“README.md”比较");
  await page.locator(".file-compare .lm-empty__title").waitFor();
  const title = await page.locator(".file-compare .lm-empty__title").innerText();
  assert(title.includes("不是文本文件"), "binary state title=" + title);
  const description = await page.locator(".file-compare .lm-empty__desc").innerText();
  assert(description.includes("lume-overview.pdf"), "binary description=" + description);
  assert((await page.locator(".file-compare .diff-surface").count()) === 0, "binary file rendered a diff");
  assert((await page.locator(".file-compare").count()) === 1, "viewer unmounted on binary");
  await shot(page, { path: ".screenshots/file-compare-binary-ink.png" });
});

await step("unreadable side shows the error state with a retry action", async () => {
  await reset();
  await selectForCompare("README.md");
  await page.evaluate(() => window.__lumeMockRemovePath?.("/Users/demo/atlas/CHANGELOG.md"));
  await openContextMenu("CHANGELOG.md");
  await menuItem("与“README.md”比较").click();
  await page.locator(".file-compare .diff-state--error").waitFor();
  const detail = await page.locator(".file-compare .diff-state__detail").innerText();
  assert(detail.includes("mock file not found"), "error detail=" + detail);
  const retry = page.locator('.file-compare .lm-btn:has-text("重试")');
  assert((await retry.count()) === 1, "retry button missing");
  await shot(page, { path: ".screenshots/file-compare-error-ink.png" });
  await page.evaluate(() => window.__lumeMockRestorePath?.("/Users/demo/atlas/CHANGELOG.md"));
});

/* ------------------------------------------------------------------ */
/* 7. Linen theme screenshot of the ready-made compare scene          */
/* ------------------------------------------------------------------ */
await step("compare scene renders in the linen theme", async () => {
  await goto("/?scene=compare&theme=linen&lang=zh");
  await compareView().waitFor();
  await page.locator(".file-compare .diff-surface").waitFor();
  await shot(page, { path: ".screenshots/file-compare-linen.png" });
});

/* ------------------------------------------------------------------ */
/* 8. Report                                                           */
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
