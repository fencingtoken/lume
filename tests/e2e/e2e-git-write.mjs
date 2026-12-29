import { animationsDone, baseUrl, frames, getBrowser, persisted, quiet, shot as takeShot, storeImport, until, gotoApp, reloadApp } from "./harness.mjs";

/**
 * Git working-tree write workflow e2e (task-31).
 *
 * Covers:
 *  - Staged / Changes / Untracked sections rendered as directory tree AND flat list
 *  - fixed row layout: file-type icon | name | status badge | path | reserved actions slot
 *    (no hover overlay over status or folder count)
 *  - folder rows: folder icon + descendant count (no redundant aggregate dot), stage /
 *    unstage / discard descendants, action slot never overlaps the count
 *  - hover/focus row actions, keyboard focus, icon labels/tooltips
 *  - view toggle persisted in localStorage; stage all / unstage all / refresh
 *  - collapse state across refresh
 *  - discard confirmation for tracked restore and untracked move-to-Trash (single + folder, failure keeps the dialog)
 *  - commit composer: disabled states, button commit, Cmd+Enter, history refresh
 *  - context menu and diff tab still work
 *  - ink + paper screenshots at 1440 and 980 (tree + flat), zero console errors
 */

const base = baseUrl;
const results = [];
const errors = [];

const browser = await getBrowser();
const page = await browser.newPage({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});

await page.addInitScript(() => {
  window.__lumeClipboard = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text) => {
        window.__lumeClipboard.push(String(text));
      },
    },
  });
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

async function expandCommitBox() {
  const box = page.locator(".git-commit-box");
  if ((await box.getAttribute("data-commit-collapsed")) === "true") {
    await box.locator(".git-commit-box__collapse").click();
    await until(async () => assert((await box.getAttribute("data-commit-collapsed")) !== "true", "commit box did not expand"));
    await animationsDone(page);
  }
}

async function open(scene, theme, lang) {
  await gotoApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang);
  await quiet(page);
}

async function shot(name) {
  await takeShot(page, { path: ".screenshots/" + name + ".png" });
}

const section = (id) => page.locator('.git-section[data-section="' + id + '"]');
const fileRow = (sectionId, rel) =>
  section(sectionId).locator('[data-rel-path="' + rel + '"]');
const dirNode = (sectionId, path) =>
  section(sectionId).locator('.git-tree__dir[data-dir="' + path + '"]');
const fileCount = (sectionId) => section(sectionId).locator(".git-tree__file").count();

async function waitVisible(locator, timeout = 9000) {
  await locator.first().waitFor({ state: "visible", timeout });
}

async function waitGone(locator, timeout = 9000) {
  await locator.first().waitFor({ state: "detached", timeout });
}

async function rowAction(sectionId, rel, action) {
  const row = fileRow(sectionId, rel);
  await waitVisible(row);
  await row.hover();
  await animationsDone(page);
  const button = row.locator('[data-action="' + action + '"]');
  await button.waitFor({ state: "visible", timeout: 4000 });
  await button.click();
}

async function dirAction(sectionId, path, action) {
  const node = dirNode(sectionId, path);
  await waitVisible(node);
  await node.locator("> .git-tree__dir-row").hover();
  await animationsDone(page);
  const button = node.locator(
    '> .git-tree__dir-row > .git-row__actions [data-action="' + action + '"]',
  );
  await button.waitFor({ state: "visible", timeout: 4000 });
  await button.click();
}

async function toastText() {
  const toast = page.locator(".git-toast").first();
  await toast.waitFor({ state: "visible", timeout: 5000 });
  return (await toast.innerText()).trim();
}

async function noOverflow(label) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, label + " has horizontal overflow: " + overflow);
}

async function historyFirstSummary() {
  await page.locator(".git-tabs .lm-segmented__item").nth(1).click();
  await page.locator(".git-commit").first().waitFor({ timeout: 8000 });
  await quiet(page, { idleMs: 150 });
  return (await page.locator(".git-commit__summary").first().innerText()).trim();
}

/** Every summary in the History tab, newest first; returns to Changes. */
async function historySummaries() {
  await page.locator(".git-tabs .lm-segmented__item").nth(1).click();
  await page.locator(".git-commit").first().waitFor({ timeout: 8000 });
  await quiet(page, { idleMs: 150 });
  const summaries = (await page.locator(".git-commit__summary").allInnerTexts()).map((text) =>
    text.trim(),
  );
  await page.locator(".git-tabs .lm-segmented__item").first().click();
  await quiet(page, { idleMs: 150 });
  return summaries;
}

async function setView(mode) {
  await page.locator('.git-view-btn[data-view="' + mode + '"]').click();
  await frames(page);
}

async function waitMode(mode) {
  await page.waitForFunction(
    (expected) =>
      Array.from(document.querySelectorAll(".git-tree")).every(
        (element) => element.getAttribute("data-mode") === expected,
      ),
    mode,
    { timeout: 5000 },
  );
}

// ---------------------------------------------------------------------------
// 1. Tree structure, fixed layout, icons (ink, English, 1440px)
// ---------------------------------------------------------------------------

await open("diff", "ink", "en");

await step("sections render as Staged / Unstaged / Untracked with seeded counts", async () => {
  await waitVisible(section("staged"));
  const labels = (await page.locator(".git-section__head .git-group__label").allInnerTexts()).map(
    (label) => label.toLowerCase(),
  );
  assert(labels.includes("staged"), "missing Staged: " + JSON.stringify(labels));
  assert(labels.includes("unstaged"), "missing Unstaged: " + JSON.stringify(labels));
  assert(labels.includes("untracked"), "missing Untracked: " + JSON.stringify(labels));
  assert((await fileCount("staged")) === 2, "staged count " + (await fileCount("staged")));
  assert((await fileCount("changes")) === 3, "changes count " + (await fileCount("changes")));
  assert((await fileCount("untracked")) === 4, "untracked count " + (await fileCount("untracked")));
  const position = await section("staged")
    .locator(".git-section__head")
    .evaluate((element) => getComputedStyle(element).position);
  assert(position === "sticky", "section header is not sticky: " + position);
});

await step("file rows use a fixed icon | name | badge | path | actions layout", async () => {
  const row = fileRow("staged", "docs/architecture.md");
  await waitVisible(row);
  const metrics = await row.evaluate((element) => {
    const box = (selector) => {
      const target = element.querySelector(selector);
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { x: rect.x, right: rect.right, width: rect.width, height: rect.height };
    };
    const actions = element.querySelector(".git-row__actions");
    return {
      icon: box("svg.file-icon"),
      iconBase: element.querySelector("svg.file-icon")?.getAttribute("data-base"),
      iconGlyph: element.querySelector("svg.file-icon")?.getAttribute("data-glyph"),
      name: box(".git-row__name"),
      badge: box(".git-status-badge"),
      path: box(".git-row__path"),
      pathText: element.querySelector(".git-row__path")?.textContent ?? null,
      stats: box(".git-row__stats"),
      actions: box(".git-row__actions"),
      actionsPosition: actions ? getComputedStyle(actions).position : "missing",
      badgeText: element.querySelector(".git-status-badge")?.textContent ?? "",
      oldBadge: Boolean(element.querySelector(".git-row__badge")),
      userSelect: getComputedStyle(element).userSelect,
      treeUserSelect: getComputedStyle(document.querySelector(".git-tree")).userSelect,
    };
  });
  assert(metrics.userSelect === "none", "file row is text-selectable: " + metrics.userSelect);
  assert(metrics.treeUserSelect === "none", "tree is text-selectable: " + metrics.treeUserSelect);
  assert(metrics.iconBase === "file", "file row uses a folder glyph");
  assert(metrics.iconGlyph === "md", "architecture.md glyph is " + metrics.iconGlyph);
  assert(metrics.icon.x < metrics.name.x, "icon does not lead the filename");
  assert(metrics.name.right <= metrics.badge.x + 0.5, "name overlaps the status badge");
  assert(metrics.badge.right <= metrics.path.x + 0.5, "badge overlaps the path");
  assert(metrics.path.right <= metrics.actions.x + 0.5, "path overlaps the actions slot");
  // The tree already shows the folder above the row; only the flat list repeats it.
  assert(metrics.pathText === "", "tree row repeats its folder: " + metrics.pathText);
  assert(metrics.stats, "file row has no line counts");
  assert(metrics.path.right <= metrics.stats.x + 0.5, "path overlaps the line counts");
  assert(metrics.stats.right <= metrics.actions.x + 0.5, "line counts overlap the actions slot");
  assert(metrics.actions.width < 1, "actions slot should be collapsed at rest: " + metrics.actions.width);
  assert(metrics.actionsPosition === "static", "actions are overlaid: " + metrics.actionsPosition);
  assert(metrics.badge.width <= 16 && metrics.badge.height <= 16, "status badge too large");
  assert(metrics.badgeText === "M", "unexpected status badge " + metrics.badgeText);
  assert(!metrics.oldBadge, "legacy leading badge is still rendered");
  await row.hover();
  await animationsDone(page);
  const hoveredSlot = await row.locator(".git-row__actions").evaluate((element) => element.getBoundingClientRect().width);
  assert(hoveredSlot >= 20, "actions do not expand on hover: " + hoveredSlot);
  const slotLabel = await row.locator('[data-action="unstage"]').getAttribute("aria-label");
  assert(slotLabel === "Unstage", "action aria-label: " + slotLabel);
  const slotTitle = await row.locator('[data-action="unstage"]').getAttribute("title");
  assert(slotTitle === "Unstage", "action title: " + slotTitle);
  await noOverflow("ink tree at 1440px");
  await shot("e2e-git-write-tree-ink-1440");
});

await step("folder rows keep their count clear of the action slot and show no status dot", async () => {
  for (const [sectionId, path] of [
    ["changes", "src"],
    ["changes", "src/app"],
    ["untracked", "docs"],
    ["untracked", "src/components/icons"],
  ]) {
    const node = dirNode(sectionId, path);
    assert((await node.count()) === 1, sectionId + " missing folder " + path);
    const info = await node.evaluate((element) => {
      const rect = (selector) => {
        const target = element.querySelector(selector);
        if (!target) return null;
        const box = target.getBoundingClientRect();
        return { x: box.x, right: box.right, width: box.width };
      };
      const actions = element.querySelector(":scope > .git-tree__dir-row > .git-row__actions");
      return {
        count: rect(":scope > .git-tree__dir-row > .git-tree__dir-main .git-tree__count"),
        dotCount: element.querySelectorAll(".git-tree__dot").length,
        actions: rect(":scope > .git-tree__dir-row > .git-row__actions"),
        actionsPosition: actions ? getComputedStyle(actions).position : "missing",
        folderGlyph: element
          .querySelector(":scope > .git-tree__dir-row > .git-tree__dir-main svg.file-icon")
          ?.getAttribute("data-base"),
        oldBadge: Boolean(element.querySelector(".git-row__badge")),
      };
    });
    assert(info.folderGlyph === "folder", "folder " + path + " has no folder glyph");
    assert(info.dotCount === 0, "folder " + path + " still renders an aggregate dot");
    assert(info.count, "folder " + path + " has no count");
    assert(info.count.right <= info.actions.x + 0.5, "count overlaps actions on " + path);
    assert(info.actions.width < 1, "folder actions should be collapsed at rest on " + path);
    assert(info.actionsPosition === "static", "folder actions overlay on " + path);
    assert(!info.oldBadge, "folder " + path + " still renders a big letter badge");
  }
  await dirNode("untracked", "docs").locator("> .git-tree__dir-row").hover();
  await animationsDone(page);
  const folderHover = await dirNode("untracked", "docs")
    .locator("> .git-tree__dir-row > .git-row__actions")
    .evaluate((element) => element.getBoundingClientRect().width);
  assert(folderHover >= 20, "folder actions do not expand on hover: " + folderHover);
  await shot("e2e-git-write-folder-actions-ink");
});

// ---------------------------------------------------------------------------
// 2. Tree / flat view toggle, persisted
// ---------------------------------------------------------------------------

await step("flat list toggle keeps sections, icons, badges and actions", async () => {
  await setView("flat");
  await waitMode("flat");
  assert((await page.locator(".git-view-btn[data-view=flat]").getAttribute("aria-pressed")) === "true", "flat toggle not pressed");
  assert((await page.locator('.git-section[data-section="changes"] .git-tree__dir').count()) === 0, "flat mode still renders folders");
  assert((await fileCount("changes")) === 3, "flat changes count");
  const names = await section("changes").locator(".git-row__name").allInnerTexts();
  assert(names[0] === "README.md", "flat order: " + JSON.stringify(names));
  const row = fileRow("changes", "src/app/session.ts");
  const rowInfo = await row.evaluate((element) => ({
    icon: Boolean(element.querySelector("svg.file-icon")),
    badge: element.querySelector(".git-status-badge")?.textContent,
    path: element.querySelector(".git-row__path")?.textContent,
    slot: Boolean(element.querySelector(".git-row__actions")),
  }));
  assert(rowInfo.icon && rowInfo.badge === "M" && rowInfo.path === "src/app" && rowInfo.slot, "flat row incomplete: " + JSON.stringify(rowInfo));
  // Line counts of the worktree side (mock README fixture: two lines rewritten).
  const readme = fileRow("changes", "README.md");
  const counts = [await readme.locator(".git-row__add").textContent(), await readme.locator(".git-row__del").textContent()];
  assert(counts[0] === "+2" && counts[1] === "−2", "README.md line counts: " + JSON.stringify(counts));
  assert((await readme.getAttribute("aria-label")).includes("+2 −2"), "row label lacks the line counts");
  // A binary file gets no numbers.
  assert((await fileRow("untracked", "assets/lume-cover.png").locator(".git-row__stats").count()) === 0, "binary row shows line counts");
  await shot("e2e-git-write-flat-ink-1440");
});

await step("view toggle choice survives a reload", async () => {
  const stored = await page.evaluate(() => localStorage.getItem("lume.git.changesView"));
  assert(stored === "flat", "view preference not stored: " + stored);
  await reloadApp(page);
  await quiet(page);
  await waitVisible(section("changes"));
  await waitMode("flat");
  assert((await page.locator(".git-view-btn[data-view=flat]").getAttribute("aria-pressed")) === "true", "flat not restored");
  await setView("tree");
  await waitMode("tree");
  assert((await dirNode("changes", "src").count()) === 1, "tree not restored");
});

await step("tree and flat render at 980px without overlap", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("ink tree at 980px"));
  await shot("e2e-git-write-tree-ink-980");
  await setView("flat");
  await waitMode("flat");
  await noOverflow("ink flat at 980px");
  await shot("e2e-git-write-flat-ink-980");
  await setView("tree");
  await waitMode("tree");
  await page.setViewportSize({ width: 1440, height: 900 });
  await frames(page);
});

await step("hover and keyboard focus reveal the reserved action slot", async () => {
  const row = fileRow("changes", "README.md");
  await row.hover();
  await animationsDone(page);
  const opacity = await row
    .locator(".git-row__actions")
    .evaluate((element) => getComputedStyle(element).opacity);
  assert(opacity === "1", "row actions not revealed on hover: " + opacity);
  await row.locator('[data-action="stage"]').focus();
  const focused = await row
    .locator(".git-row__actions")
    .evaluate((element) => getComputedStyle(element).opacity);
  assert(focused === "1", "row actions not visible on focus: " + focused);
  await page.keyboard.press("Escape");
});

// ---------------------------------------------------------------------------
// 3. Stage / unstage / stage all (tree)
// ---------------------------------------------------------------------------

await step("collapsing a folder survives a refresh", async () => {
  const toggle = dirNode("untracked", "docs").locator("> .git-tree__dir-row > [data-dir-toggle]");
  await toggle.click();
  await until(async () =>
    assert(
      (await dirNode("untracked", "docs").locator("> .git-tree__children").count()) === 0,
      "docs did not collapse",
    ),
  );
  assert((await toggle.getAttribute("aria-expanded")) === "false", "aria-expanded not false");
  // The changes view has no manual refresh now; use the native menu fallback.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("lume:menu", { detail: "refresh" })));
  // Absence check: let the refreshed status render before looking.
  await quiet(page, { idleMs: 300 });
  assert(
    (await dirNode("untracked", "docs").locator("> .git-tree__children").count()) === 0,
    "collapse state lost on refresh",
  );
  await toggle.click();
  await until(async () =>
    assert(
      (await dirNode("untracked", "docs").locator("> .git-tree__children").count()) === 1,
      "docs did not expand",
    ),
  );
});

await step("row buttons mounted while a write is busy start disabled and re-enable after", async () => {
  // Row buttons get `disabled` from a layout effect, not a prop; a folder
  // expanded mid-write must still mount disabled buttons.
  const docs = dirNode("untracked", "docs");
  const toggle = docs.locator("> .git-tree__dir-row > [data-dir-toggle]");
  const buttonStates = () =>
    docs.locator(".git-row__action").evaluateAll((buttons) => buttons.map((button) => button.disabled));
  await toggle.click();
  await until(async () =>
    assert((await docs.locator("> .git-tree__children").count()) === 0, "docs did not collapse"),
  );
  // Hold the next stage request until the test releases it.
  await page.evaluate(
    "(async () => { const { useAppStore } = await (" + storeImport + ");" +
      " const original = useAppStore.getState().stageGit;" +
      " useAppStore.setState({ stageGit: async (...args) => {" +
      "   await new Promise((resolve) => { window.__lumeReleaseStage = resolve; });" +
      "   useAppStore.setState({ stageGit: original });" +
      "   return original(...args);" +
      " } }); })()",
  );
  await frames(page);
  try {
    await rowAction("changes", "README.md", "stage");
    await until(async () =>
      assert(
        await page.evaluate(() => typeof window.__lumeReleaseStage === "function"),
        "stage request was not held",
      ),
    );
    await until(async () => {
      const states = await buttonStates();
      assert(states.length > 0 && states.every(Boolean), "folder button not disabled while busy: " + JSON.stringify(states));
    });
    await until(async () => {
      const states = await page.evaluate(() => ({
        stageAll: Array.from(document.querySelectorAll('.git-section [data-action="stage-all"]')).map((button) => button.disabled),
        discardAll: Array.from(document.querySelectorAll('.git-section [data-action="discard-all"]')).map((button) => button.disabled),
        stageAllChanges: document.querySelector('[data-action="stage-all-changes"]')?.disabled,
      }));
      assert(states.stageAll.length > 0 && states.stageAll.every(Boolean), "section stage-all not disabled while busy: " + JSON.stringify(states));
      assert(states.discardAll.length === 2 && states.discardAll.every(Boolean), "section discard-all not disabled while busy: " + JSON.stringify(states));
      assert(states.stageAllChanges === true, "toolbar stage-all-changes not disabled while busy: " + states.stageAllChanges);
    });
    await toggle.click();
    await until(async () =>
      assert((await docs.locator("> .git-tree__children .git-tree__file").count()) > 0, "docs did not expand"),
    );
    const mounted = await docs.locator("> .git-tree__children .git-row__action").evaluateAll((buttons) =>
      buttons.map((button) => button.disabled),
    );
    assert(mounted.length > 0 && mounted.every(Boolean), "buttons mounted while busy are enabled: " + JSON.stringify(mounted));
  } finally {
    // Never leave the write held (or the hook installed) for later steps.
    await page.evaluate(() => window.__lumeReleaseStage?.());
  }
  await waitVisible(fileRow("staged", "README.md"));
  await until(async () => {
    const states = await buttonStates();
    assert(states.length > 0 && states.every((value) => !value), "buttons stayed disabled after the write: " + JSON.stringify(states));
  });
  await until(async () => {
    const states = await page.evaluate(() => ({
      stageAll: Array.from(document.querySelectorAll('.git-section [data-action="stage-all"]')).map((button) => button.disabled),
      discardAll: Array.from(document.querySelectorAll('.git-section [data-action="discard-all"]')).map((button) => button.disabled),
      stageAllChanges: document.querySelector('[data-action="stage-all-changes"]')?.disabled,
    }));
    assert(states.stageAll.length > 0 && states.stageAll.every((value) => !value), "section stage-all stayed disabled: " + JSON.stringify(states));
    assert(states.discardAll.length === 2 && states.discardAll.every((value) => !value), "section discard-all stayed disabled: " + JSON.stringify(states));
    assert(states.stageAllChanges === false, "toolbar stage-all-changes stayed disabled: " + states.stageAllChanges);
  });
  // Put README.md back so the following steps start from the seeded state.
  await page.evaluate(
    "(async () => { const { useAppStore } = await (" + storeImport + ");" +
      " delete window.__lumeReleaseStage; await useAppStore.getState().unstageGit(['README.md']); })()",
  );
  await waitVisible(fileRow("changes", "README.md"));
  await page.locator(".git-toast").first().waitFor({ state: "detached", timeout: 8000 }).catch(() => {});
});

await step("stage a changed file and move it into Staged", async () => {
  await rowAction("changes", "README.md", "stage");
  await waitVisible(fileRow("staged", "README.md"));
  await waitGone(fileRow("changes", "README.md"));
  assert((await fileCount("staged")) === 3, "staged after stage " + (await fileCount("staged")));
  const toast = await toastText();
  assert(toast.includes("1 file staged"), "unexpected stage toast: " + toast);
});

await step("folder stage, folder unstage and folder re-stage apply to descendants", async () => {
  await dirAction("changes", "src/components", "stage");
  await waitVisible(fileRow("staged", "src/components/Button.tsx"));
  await waitGone(dirNode("changes", "src/components"));
  assert((await fileCount("staged")) === 4, "staged after folder stage " + (await fileCount("staged")));

  await dirAction("staged", "src/components", "unstage");
  await waitVisible(fileRow("changes", "src/components/Button.tsx"));
  await waitGone(fileRow("staged", "src/components/Button.tsx"));
  const toast = await toastText();
  assert(toast.includes("1 file unstaged"), "folder unstage toast: " + toast);

  await dirAction("changes", "src/components", "stage");
  await waitVisible(fileRow("staged", "src/components/Button.tsx"));
});

await step("unstage a file returns it to Changes", async () => {
  await rowAction("staged", "docs/architecture.md", "unstage");
  await waitVisible(fileRow("changes", "docs/architecture.md"));
  await waitGone(fileRow("staged", "docs/architecture.md"));
  const toast = await toastText();
  assert(toast.includes("1 file unstaged"), "unexpected unstage toast: " + toast);
});

await step("Stage all stages changes and untracked files, Unstage all reverts them", async () => {
  // Stage-all now lives on each section header: Changes and Untracked each own
  // their action, so a global "stage everything" click is two scoped clicks.
  await page.locator('.git-section[data-section="changes"] [data-action="stage-all"]').click();
  await page.locator('.git-section[data-section="changes"]').waitFor({ state: "detached", timeout: 9000 });
  await page.locator('.git-section[data-section="untracked"] [data-action="stage-all"]').click();
  await page.locator('.git-section[data-section="changes"]').waitFor({ state: "detached", timeout: 9000 });
  await page.locator('.git-section[data-section="untracked"]').waitFor({ state: "detached", timeout: 9000 });
  assert((await page.locator('.git-section[data-section="untracked"]').count()) === 0, "untracked remains after stage all");
  assert((await fileCount("staged")) === 9, "staged total after stage all " + (await fileCount("staged")));

  await page.locator('.git-section[data-section="staged"] [data-action="unstage-all"]').click();
  await page.locator('.git-section[data-section="staged"]').waitFor({ state: "detached", timeout: 9000 });
  await waitVisible(section("changes"));
  assert((await fileCount("changes")) === 4, "changes after unstage all " + (await fileCount("changes")));
  assert((await fileCount("untracked")) === 5, "untracked after unstage all " + (await fileCount("untracked")));
});

// ---------------------------------------------------------------------------
// 4. Discard with confirmation (file + folder, tracked + untracked)
// ---------------------------------------------------------------------------

await step("discard a tracked change requires confirmation and can be cancelled", async () => {
  const row = fileRow("changes", "src/app/session.ts");
  await row.hover();
  await animationsDone(page);
  await row.locator('[data-action="discard"]').click();
  const dialog = page.locator(".git-discard-dialog");
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  const text = await dialog.innerText();
  assert(text.includes("Discard changes?"), "unexpected dialog title: " + text.replace(/\n/g, " | "));
  assert(text.includes("1 tracked file"), "tracked count missing: " + text.replace(/\n/g, " | "));
  assert(text.includes("Staged content is kept"), "discard must say staged content stays: " + text.replace(/\n/g, " | "));
  assert(text.includes("cannot be recovered"), "missing irreversibility warning");
  await shot("e2e-git-write-discard-ink");
  await page.locator('[data-action="cancel-discard"]').click();
  await dialog.waitFor({ state: "detached", timeout: 4000 });
  assert((await row.count()) === 1, "cancel discarded the file");

  await row.hover();
  await animationsDone(page);
  await row.locator('[data-action="discard"]').click();
  await page.locator(".git-discard-dialog").waitFor({ state: "visible", timeout: 4000 });
  await page.locator('[data-action="confirm-discard"]').click();
  await waitGone(row);
  const toast = await toastText();
  assert(toast.includes("1 change discarded"), "unexpected discard toast: " + toast);
});

await step("a single untracked file moves to the Trash; a failure keeps the dialog open", async () => {
  await rowAction("untracked", "docs/guide/keyboard.md", "discard");
  const dialog = page.locator(".git-discard-dialog");
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  const text = await dialog.innerText();
  assert(text.includes("Move untracked files to the Trash?"), "unexpected trash title: " + text.replace(/\n/g, " | "));
  assert(text.includes("moved to the Trash"), "missing Trash explanation");
  assert(!text.includes("permanently"), "untracked removal must not claim a permanent delete");
  // First attempt fails like a refused Trash move: the dialog stays, with the reason.
  await page.evaluate(() => {
    window.__lumeMockTrashFail = true;
  });
  await page.locator('[data-action="confirm-discard"]').click();
  await dialog.locator("[data-discard-error]").waitFor({ state: "visible", timeout: 4000 });
  const failure = await dialog.locator("[data-discard-error]").innerText();
  assert(failure.includes("Could not move to the Trash"), "trash failure copy: " + failure);
  assert((await fileRow("untracked", "docs/guide/keyboard.md").count()) === 1, "failed trash removed the row");
  await page.locator('[data-action="confirm-discard"]').click();
  await dialog.waitFor({ state: "detached", timeout: 4000 });
  await waitGone(fileRow("untracked", "docs/guide/keyboard.md"));
  const toast = await toastText();
  assert(toast.includes("1 untracked file moved to the Trash"), "unexpected trash toast: " + toast);
});

await step("deleting an untracked folder applies to its descendants", async () => {
  await dirAction("untracked", "src/components", "discard");
  const dialog = page.locator(".git-discard-dialog");
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  assert((await dialog.innerText()).includes("Move untracked files to the Trash?"), "folder trash title");
  await page.locator('[data-action="confirm-discard"]').click();
  await waitGone(dirNode("untracked", "src/components"));
  await waitGone(fileRow("untracked", "src/components/icons/moon.tsx"));
  const toast = await toastText();
  assert(toast.includes("1 untracked file moved to the Trash"), "folder trash toast: " + toast);
});

// ---------------------------------------------------------------------------
// 5. Commit composer
// ---------------------------------------------------------------------------

await step("the changes toolbar syncs the branch and reports the result", async () => {
  const button = page.locator('[data-action="sync"]');
  assert((await button.count()) === 1, "the changes toolbar has no sync button");
  assert(!(await button.isDisabled()), "sync is disabled on a branch with an upstream");
  const title = await button.getAttribute("title");
  assert(title.includes("origin/"), "sync title does not name the upstream: " + title);
  await button.click();
  await until(
    async () => {
      const text = await page
        .locator(".git-toast")
        .first()
        .innerText()
        .catch(() => "");
      assert(text.trim().startsWith("Already up to date"), "unexpected sync toast: " + text);
    },
    { timeout: 8000 },
  );
  assert((await button.getAttribute("aria-busy")) === "false", "sync stayed busy");
});

await step("commit button stays disabled without a message or staged changes", async () => {
  await expandCommitBox();
  const button = page.locator('[data-action="commit"]');
  assert(await button.isDisabled(), "commit enabled with no staged changes");
  await rowAction("changes", "README.md", "stage");
  await waitVisible(fileRow("staged", "README.md"));
  assert(await button.isDisabled(), "commit enabled with an empty message");
  await page.locator(".git-commit-box__input").fill("chore: tidy working tree");
  await until(async () => {
    assert(!(await button.isDisabled()), "commit still disabled with message + staged change");
  });
  const countText = await page.locator(".git-commit-box__count").innerText();
  assert(countText.includes("1 staged"), "staged count label: " + countText);
  const placeholder = await page.locator(".git-commit-box__input").getAttribute("placeholder");
  assert(placeholder === "Commit message", "commit placeholder: " + placeholder);
  const commitLabel = await page.locator('[data-action="commit"]').innerText();
  assert(commitLabel.includes("Commit"), "commit button label: " + commitLabel);
});

await step("committing with the button clears the message and refreshes history", async () => {
  await expandCommitBox();
  await rowAction("changes", "src/components/Button.tsx", "stage");
  await rowAction("untracked", "docs/product-notes.md", "stage");
  await waitVisible(fileRow("staged", "docs/product-notes.md"));
  const countText = await page.locator(".git-commit-box__count").innerText();
  assert(countText.includes("3 staged"), "expected 3 staged, got " + countText);
  await page.locator('[data-action="commit"]').click();
  await page.locator('.git-section[data-section="staged"]').waitFor({ state: "detached", timeout: 12000 });
  const toast = await toastText();
  assert(toast.startsWith("Committed "), "unexpected commit toast: " + toast);
  assert(toast.length === "Committed ".length + 7, "toast should carry a 7-char hash: " + toast);
  assert((await page.locator(".git-commit-box__input").inputValue()) === "", "message not cleared");
  await shot("e2e-git-write-after-commit-ink");
  const summary = await historyFirstSummary();
  assert(summary === "chore: tidy working tree", "history did not refresh: " + summary);
  await page.locator(".git-tabs .lm-segmented__item").first().click();
  await quiet(page, { idleMs: 150 });
});

await step("Cmd+Enter commits the staged index", async () => {
  await expandCommitBox();
  await rowAction("untracked", "src/app/state.ts", "stage");
  await waitVisible(fileRow("staged", "src/app/state.ts"));
  const input = page.locator(".git-commit-box__input");
  await input.fill("feat: final pass");
  await frames(page);
  await input.focus();
  await page.keyboard.press("Meta+Enter");
  await page.locator('.git-section[data-section="staged"]').waitFor({ state: "detached", timeout: 12000 });
  assert((await input.inputValue()) === "", "Cmd+Enter did not clear the message");
  const summary = await historyFirstSummary();
  assert(summary === "feat: final pass", "Cmd+Enter commit not in history: " + summary);
  await page.locator(".git-tabs .lm-segmented__item").first().click();
  await quiet(page, { idleMs: 150 });
});


await step("amend arms from HEAD, fills the message and replaces the tip", async () => {
  await expandCommitBox();
  // HEAD is the commit Cmd+Enter just made.
  const before = await historySummaries();
  assert(before[0] === "feat: final pass", "HEAD is not the last commit: " + before[0]);

  const amendButton = page.locator('[data-action="amend"]');
  assert((await amendButton.getAttribute("aria-pressed")) === "false", "amend starts armed");
  await amendButton.click();
  await until(async () =>
    assert((await amendButton.getAttribute("aria-pressed")) === "true", "amend did not arm"),
  );
  // The box fills with HEAD's message, and the armed state stays visible while
  // the message is rewritten.
  const input = page.locator(".git-commit-box__input");
  await until(async () =>
    assert((await input.inputValue()) === "feat: final pass", "no HEAD message: " + (await input.inputValue())),
  );
  assert((await page.locator("[data-amend-chip]").count()) === 1, "no amend chip");
  const label = await page.locator('[data-action="commit"]').innerText();
  assert(label.includes("Amend commit"), "commit button was not relabelled: " + label);
  // Rewording alone is the point of an amend, so nothing has to be staged.
  await input.fill("refactor: reworded tip");
  await frames(page);
  await page.locator('[data-action="commit"]').click();
  // The previous step's "Committed" toast may still be on screen, so wait for
  // this one instead of reading whatever toast is visible.
  await until(
    async () => {
      const text = await page
        .locator(".git-toast")
        .first()
        .innerText()
        .catch(() => "");
      assert(text.trim().startsWith("Amended "), "unexpected amend toast: " + text);
    },
    { timeout: 8000 },
  );
  await until(async () =>
    assert((await amendButton.getAttribute("aria-pressed")) === "false", "amend stayed armed"),
  );
  assert((await input.inputValue()) === "", "message not cleared after amend");

  const after = await historySummaries();
  assert(after.length === before.length, "the amend added a commit instead of replacing one");
  assert(after[0] === "refactor: reworded tip", "history did not show the amended message: " + after[0]);
});

await step("disarming amend brings the plain commit box back", async () => {
  await expandCommitBox();
  const amendButton = page.locator('[data-action="amend"]');
  await amendButton.click();
  await until(async () =>
    assert((await amendButton.getAttribute("aria-pressed")) === "true", "amend did not arm"),
  );
  const input = page.locator(".git-commit-box__input");
  await until(async () =>
    assert((await input.inputValue()).length > 0, "HEAD message did not fill the box"),
  );
  await amendButton.click();
  await until(async () =>
    assert((await amendButton.getAttribute("aria-pressed")) === "false", "amend did not disarm"),
  );
  assert((await input.inputValue()) === "", "HEAD message was left behind after disarming");
  assert((await page.locator("[data-amend-chip]").count()) === 0, "amend chip stayed");
});

// ---------------------------------------------------------------------------
// 6. Existing diff + context menu behaviour survives the rewrite
// ---------------------------------------------------------------------------

await step("context menu has open, write actions and path copies (no duplicate open)", async () => {
  const row = fileRow("untracked", "assets/lume-cover.png");
  assert((await row.count()) === 1, "no untracked row to open");
  await row.click({ button: "right" });
  await page.locator(".lm-menu").first().waitFor({ timeout: 4000 });
  const menu = await page.locator(".lm-menu").first().innerText();
  for (const label of [
    "Open diff",
    "Open file",
    "Reveal in Finder",
    "Stage",
    "Move to Trash",
    "Copy relative path",
    "Copy absolute path",
  ]) {
    assert(menu.includes(label), "context menu missing '" + label + "': " + menu.replace(/\n/g, " | "));
  }
  assert(!menu.includes("Open original file"), "duplicate Open original file is back: " + menu.replace(/\n/g, " | "));
  await shot("e2e-git-write-menu-ink");
  await page.locator(".lm-menu__item", { hasText: "Copy absolute path" }).click();
  await until(async () => {
    const copied = await page.evaluate(() => window.__lumeClipboard?.at(-1));
    assert(copied === "/Users/demo/atlas/assets/lume-cover.png", "absolute path clipboard: " + copied);
  });
  assert((await toastText()).includes("Copied"), "path copy shows no Copied toast");

  await row.click({ button: "right" });
  await page.locator(".lm-menu").first().waitFor({ timeout: 4000 });
  await page.locator(".lm-menu__item", { hasText: "Open file" }).click();
  await until(async () => {
    assert((await page.locator(".lm-menu").count()) === 0, "open file did not close the menu");
  });
  const labels = await page.locator(".tabbar__label").allInnerTexts();
  assert(labels.includes("lume-cover.png"), "open file did not open a file tab: " + JSON.stringify(labels));

  await frames(page);
  await row.click();
  await page.locator(".diff-root").first().waitFor({ timeout: 9000 });
  const selectable = await page.evaluate(() => {
    const content = document.querySelector(".diff-surface .cm-content");
    return content ? getComputedStyle(content).userSelect : "missing";
  });
  assert(selectable !== "none", "diff content is not selectable");
  await shot("e2e-git-write-diff-ink");
});

await step("a working-tree diff tab stages and unstages its file", async () => {
  const row = section("changes").locator(".git-tree__file").first();
  await waitVisible(row);
  const rel = await row.getAttribute("data-rel-path");
  await row.click();
  const stageButton = page.locator('.diff-root [data-action="diff-stage"]');
  await stageButton.first().waitFor({ state: "visible", timeout: 9000 });
  assert((await page.locator('.diff-root [data-action="diff-discard"]').count()) === 1, "diff tab has no discard");
  await stageButton.first().click();
  await waitVisible(fileRow("staged", rel));
  const unstageButton = page.locator('.diff-root [data-action="diff-unstage"]');
  await unstageButton.first().waitFor({ state: "visible", timeout: 5000 });
  await unstageButton.first().click();
  await waitVisible(fileRow("changes", rel));
  await stageButton.first().waitFor({ state: "visible", timeout: 5000 });
});

await step("hunks stage, unstage and discard one at a time; ignoring whitespace turns them off", async () => {
  // README.md was committed by the commit steps above; any modified file works.
  const row = section("changes").locator(".git-tree__file").first();
  await waitVisible(row);
  await row.click();
  // Earlier diff tabs stay mounted (hidden) in the viewer cache; scope to the visible one.
  const root = page.locator(".diff-root:visible");
  const bars = root.locator(".diff-hunk-bar");
  const op = (name, side = "unstaged") =>
    root.locator('.diff-hunk-bar__item[data-side="' + side + '"] .diff-hunk-bar__btn[data-hunk-op="' + name + '"]');
  await until(
    async () => {
      const shown = await op("stage").count();
      if (shown === 0) {
        const diag = await page.evaluate(() => ({
          roots: document.querySelectorAll(".diff-root").length,
          bars: document.querySelectorAll(".diff-hunk-bar").length,
          head: [...document.querySelectorAll(".diff-head__name")].map((node) => node.textContent).join(","),
        }));
        throw new Error("no hunk bars yet: " + JSON.stringify(diag));
      }
    },
    { timeout: 9000 },
  );
  const unstagedBefore = await op("stage").count();
  assert(unstagedBefore >= 1, "no hunk bars on a modified file");
  // Split is the default layout: the buttons live in the gap between the two
  // editors, not in a bar that pushes the code apart.
  if ((await root.locator(".diff-surface.is-split").count()) > 0) {
    assert((await root.locator(".diff-hunk-gap .diff-hunk-bar__btn").count()) > 0, "split view has no gap buttons");
    assert((await root.locator(".cm-editor .diff-hunk-bar").count()) === 0, "split view still draws bars inside the code");
    // 24px click targets in the 32px gap.
    const gapButton = await root
      .locator(".diff-hunk-gap .diff-hunk-bar__btn")
      .first()
      .evaluate((element) => {
        const box = element.getBoundingClientRect();
        const gap = element.closest(".diff-hunk-gap").getBoundingClientRect();
        return { width: box.width, height: box.height, inside: box.left >= gap.left && box.right <= gap.right };
      });
    assert(gapButton.width >= 24 && gapButton.height >= 24, "gap button target too small: " + JSON.stringify(gapButton));
    assert(gapButton.inside, "gap button overflows the gap: " + JSON.stringify(gapButton));
  }
  // The buttons are keyboard reachable: focus one and press Enter.
  await op("stage").first().focus();
  await page.keyboard.press("Enter");
  await until(async () => {
    assert((await op("unstage", "staged").count()) === 1, "staged hunk did not appear");
    assert((await op("stage").count()) === unstagedBefore - 1, "staged hunk is still offered as unstaged");
  });
  await op("unstage", "staged").first().click();
  await until(async () => {
    assert((await op("unstage", "staged").count()) === 0, "hunk did not unstage");
    assert((await op("stage").count()) === unstagedBefore, "unstaged hunk did not come back");
  });

  // Ignore whitespace: no hunk actions, and a note says why; turning it off restores them.
  const toggle = root.locator('[data-action="diff-ignore-whitespace"]');
  await toggle.click();
  await until(async () => {
    assert((await toggle.getAttribute("aria-pressed")) === "true", "toggle did not turn on");
    assert((await bars.count()) === 0, "hunk bars stayed while whitespace is ignored");
    assert((await root.locator('[data-hunk-notice="whitespace"]').count()) === 1, "no note about disabled hunks");
  });
  await toggle.click();
  await until(async () => {
    assert((await op("stage").count()) === unstagedBefore, "hunk bars did not come back");
  });

  // Discard asks first; cancelling keeps the hunk, confirming removes it.
  page.once("dialog", (dialog) => void dialog.dismiss());
  await op("discard").first().click();
  await until(async () => {
    assert((await op("discard").count()) === unstagedBefore, "a cancelled discard removed the hunk");
  });
  let confirmText = "";
  page.once("dialog", (dialog) => {
    confirmText = dialog.message();
    void dialog.accept();
  });
  await op("discard").first().click();
  await until(async () => {
    assert(confirmText.includes("Discard this hunk?"), "discard did not ask first: " + confirmText);
    assert((await op("discard").count()) === unstagedBefore - 1, "confirmed discard kept the hunk");
  });
});

await step("a diff opens its file (edit / preview) from the toolbar", async () => {
  const row = section("changes").locator(".git-tree__file").first();
  await waitVisible(row);
  await row.click();
  const root = page.locator(".diff-root:visible");
  await root.locator('[data-action="diff-open-file"]').waitFor();
  const name = (await root.locator(".diff-head__name").innerText()).trim();
  await root.locator('[data-action="diff-open-file"]').click();
  await until(async () => {
    const active = (await page.locator(".tabbar__tab.is-active").innerText()).trim();
    if (!active.includes(name) || active.includes("Diff")) throw new Error("active tab is " + JSON.stringify(active));
  });
});

await noOverflow("ink app at 1440px");

// ---------------------------------------------------------------------------
// 7. Paper theme + Chinese at 1440 and 980 (tree + flat)
// ---------------------------------------------------------------------------

await open("diff", "paper", "zh");

await step("paper tree and flat render at 1440px with zh labels", async () => {
  await expandCommitBox();
  await waitVisible(section("staged"));
  const labels = await page.locator(".git-section__head .git-group__label").allInnerTexts();
  for (const label of ["已暂存", "未暂存", "未跟踪"]) {
    assert(labels.includes(label), "missing zh section " + label + ": " + JSON.stringify(labels));
  }
  const placeholder = await page.locator(".git-commit-box__input").getAttribute("placeholder");
  assert(placeholder === "提交信息", "zh placeholder: " + placeholder);
  assert(await page.locator('[data-action="commit"]').isDisabled(), "zh commit should start disabled");
  const stageAll = await page.locator('.git-section [data-action="stage-all"]').first().innerText();
  assert(stageAll.includes("全部暂存"), "zh stage-all label: " + stageAll);
  const discardAll = await page.locator('.git-section [data-action="discard-all"]').allInnerTexts();
  assert(discardAll.length === 2 && discardAll.every((label) => label.includes("全部放弃")), "zh discard-all labels: " + JSON.stringify(discardAll));
  assert((await page.locator('.git-section[data-section="staged"] [data-action="discard-all"]').count()) === 0, "zh staged section has discard-all");
  const stageAllChanges = page.locator('[data-action="stage-all-changes"]');
  const stageAllChangesTitle = await stageAllChanges.getAttribute("title");
  assert(stageAllChangesTitle.includes("atlas") && stageAllChangesTitle.includes("未暂存"), "zh stage-all-changes title: " + stageAllChangesTitle);
  assert((await stageAllChanges.getAttribute("aria-label")) === stageAllChangesTitle, "zh stage-all-changes aria-label mismatch");
  await shot("e2e-git-write-tree-paper-1440");
  await setView("flat");
  await waitMode("flat");
  await shot("e2e-git-write-flat-paper-1440");
  await setView("tree");
  await waitMode("tree");
});

await step("paper tree and flat render at 980px without overflow", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("paper tree at 980px"));
  await shot("e2e-git-write-tree-paper-980");
  await setView("flat");
  await waitMode("flat");
  await noOverflow("paper flat at 980px");
  await shot("e2e-git-write-flat-paper-980");
  await setView("tree");
  await waitMode("tree");
});

await step("zh row action toasts and updates the tree", async () => {
  await rowAction("changes", "README.md", "stage");
  await waitVisible(fileRow("staged", "README.md"));
  const toast = await toastText();
  assert(toast.includes("已暂存 1 个文件"), "unexpected zh stage toast: " + toast);
  await shot("e2e-git-write-paper-980");
});

await step("zh discard confirmation is localized and non-destructive on cancel", async () => {
  const row = fileRow("changes", "src/app/session.ts");
  await row.hover();
  await animationsDone(page);
  await row.locator('[data-action="discard"]').click();
  const dialog = page.locator(".git-discard-dialog");
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  const text = await dialog.innerText();
  assert(text.includes("放弃更改？"), "zh discard title missing: " + text.replace(/\n/g, " | "));
  assert(text.includes("已暂存的内容会保留"), "zh discard must say staged content stays");
  assert(text.includes("无法找回"), "zh irreversibility warning missing");
  await page.locator('[data-action="cancel-discard"]').click();
  await dialog.waitFor({ state: "detached", timeout: 4000 });
  assert((await row.count()) === 1, "zh cancel discarded the file");
});

await step("zh folder discard confirms and applies to descendants", async () => {
  await dirAction("changes", "src", "discard");
  const dialog = page.locator(".git-discard-dialog");
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  const text = await dialog.innerText();
  assert(text.includes("放弃更改？"), "folder discard title: " + text.replace(/\n/g, " | "));
  assert(text.includes("2 个已跟踪文件"), "folder discard count: " + text.replace(/\n/g, " | "));
  await page.locator('[data-action="confirm-discard"]').click();
  await waitGone(dirNode("changes", "src"));
  const toast = await toastText();
  assert(toast.includes("已放弃 2 处更改"), "folder discard toast: " + toast);
});

// ---------------------------------------------------------------------------
// Review progress: viewed marks, mark-and-next, changed-since-viewed, reload,
// finish -> commit box (store/slices/review.ts, docs/GIT.md "Review progress")
// ---------------------------------------------------------------------------

const anyRow = (rel) => page.locator('.git-tree__file[data-rel-path="' + rel + '"]').first();

await step("review: the row checkbox marks a file viewed", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open("diff", "ink", "en");
  const row = anyRow("README.md");
  await row.hover();
  // 24 x 24 hit area around the 16px checkbox (its ::before): clicks 3px
  // above / below the drawn box still land on the checkbox.
  const hit = await row.locator('[data-action="toggle-viewed"]').evaluate((element) => {
    const box = element.getBoundingClientRect();
    const before = getComputedStyle(element, "::before");
    const x = box.left + box.width / 2;
    return {
      width: box.width - parseFloat(before.left) - parseFloat(before.right),
      height: box.height - parseFloat(before.top) - parseFloat(before.bottom),
      above: document.elementFromPoint(x, box.top - 3) === element,
      below: document.elementFromPoint(x, box.bottom + 3) === element,
    };
  });
  assert(hit.width >= 24 && hit.height >= 24 && hit.above && hit.below, "viewed checkbox hit area: " + JSON.stringify(hit));
  await row.locator('[data-action="toggle-viewed"]').click();
  await until(async () => {
    assert((await row.getAttribute("data-viewed")) === "true", "README.md row is not marked viewed");
  });
});

await step("review: Mark viewed, open next walks to the next unviewed diff", async () => {
  await anyRow("src/app/session.ts").click();
  const button = page.locator('.diff-root [data-action="review-mark-next"]');
  await button.waitFor({ state: "visible", timeout: 6000 });
  await until(async () =>
    assert((await page.locator(".diff-head__name").first().innerText()).trim() === "session.ts", "session diff not shown"),
  );
  await button.click();
  await until(async () => {
    assert((await anyRow("src/app/session.ts").getAttribute("data-viewed")) === "true", "session.ts not marked");
    const name = (await page.locator(".diff-head__name").first().innerText()).trim();
    assert(name !== "session.ts", "the next diff did not open");
  });
  await shot("e2e-git-review-ink");
});

await step("review: a viewed file edited again turns into changed since viewed", async () => {
  await page.evaluate(async () => {
    const { api } = await window.__lumeE2e.module("ipc");
    await api.writeFile("/Users/demo/atlas/README.md", "# Lume\n\nEdited again by an agent after review.\n");
  });
  const row = anyRow("README.md");
  await until(async () => {
    assert((await row.getAttribute("data-review-stale")) === "true", "README.md is not flagged as changed");
    assert((await row.getAttribute("data-viewed")) === null, "README.md is still viewed");
  }, { timeout: 8000 });
});

await step("review: viewed marks survive a reload", async () => {
  await persisted(page);
  await reloadApp(page);
  await waitVisible(anyRow("src/app/session.ts"));
  await until(async () => {
    assert((await anyRow("src/app/session.ts").getAttribute("data-viewed")) === "true", "mark lost on reload");
  }, { timeout: 8000 });
});

await step("review: Option-] past the last unviewed file finishes and focuses the commit box", async () => {
  await page.evaluate(async (imp) => {
    const { useAppStore } = await eval(imp);
    const state = useAppStore.getState();
    for (const [rootId, entries] of Object.entries(state.rootGitStatus)) {
      for (const entry of entries) await useAppStore.getState().markReviewed(rootId, entry.relPath);
    }
  }, storeImport);
  await anyRow("README.md").click();
  await page.locator(".diff-root").first().waitFor({ timeout: 6000 });
  await page.locator(".git-panel").click({ position: { x: 4, y: 4 } });
  await page.keyboard.press("Alt+BracketRight");
  await until(async () => {
    const focused = await page.evaluate(() => document.activeElement?.className ?? "");
    assert(String(focused).includes("git-commit-box__input"), "commit box not focused: " + focused);
  }, { timeout: 6000 });
});

await step("review: Clear viewed marks from the palette", async () => {
  await page.keyboard.press("Meta+k");
  await page.locator(".palette input").first().fill("clear viewed");
  await page.keyboard.press("Enter");
  await until(async () => {
    assert((await page.locator('.git-tree__file[data-viewed="true"]').count()) === 0, "rows still viewed");
  });
  await page.setViewportSize({ width: 980, height: 620 });
});

// ---------------------------------------------------------------------------
// 8. Discard all + cross-section stage all (Git panel enhancements)
// ---------------------------------------------------------------------------

await step("discard all on Unstaged asks first, cancels safely, then discards only unstaged edits", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open("diff", "ink", "en");
  await waitVisible(section("staged"));
  await waitVisible(section("changes"));
  await waitVisible(section("untracked"));
  const layout = await page.evaluate(() => {
    const head = (id) => {
      const node = document.querySelector('.git-section[data-section="' + id + '"] .git-section__head');
      const box = node.getBoundingClientRect();
      const buttons = Array.from(node.querySelectorAll(".git-group__action"));
      return {
        overflow: node.scrollWidth - node.clientWidth,
        buttons: buttons.length,
        inside: buttons.every((button) => {
          const rect = button.getBoundingClientRect();
          return rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5;
        }),
      };
    };
    const toolbar = document.querySelector(".git-actions");
    return { changes: head("changes"), untracked: head("untracked"), toolbarOverflow: toolbar.scrollWidth - toolbar.clientWidth };
  });
  assert(layout.changes.overflow <= 1 && layout.changes.buttons === 2 && layout.changes.inside, "unstaged header layout: " + JSON.stringify(layout.changes));
  assert(layout.untracked.overflow <= 1 && layout.untracked.buttons === 2 && layout.untracked.inside, "untracked header layout: " + JSON.stringify(layout.untracked));
  assert(layout.toolbarOverflow <= 1, "changes toolbar overflow: " + layout.toolbarOverflow);
  assert((await page.locator('.git-section[data-section="staged"] [data-action="discard-all"]').count()) === 0, "staged section has discard-all");
  const trigger = section("changes").locator('[data-action="discard-all"]');
  assert((await trigger.count()) === 1, "unstaged section has no discard-all");
  assert((await trigger.innerText()).trim() === "Discard all", "discard-all label: " + (await trigger.innerText()));
  const title = await trigger.getAttribute("title");
  assert(title.includes("unstaged"), "discard-all title: " + title);
  const dialog = page.locator(".git-discard-dialog");
  await trigger.click();
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  const text = await dialog.innerText();
  assert(text.includes("Discard changes?"), "dialog title: " + text.replace(/\n/g, " | "));
  assert(text.includes("3 tracked files"), "tracked count missing: " + text.replace(/\n/g, " | "));
  assert(text.includes("Staged content is kept"), "discard must say staged content stays: " + text.replace(/\n/g, " | "));
  assert(!text.includes("untracked"), "tracked-only discard mentions untracked: " + text.replace(/\n/g, " | "));
  await page.locator('[data-action="cancel-discard"]').click();
  await dialog.waitFor({ state: "detached", timeout: 4000 });
  assert((await fileCount("changes")) === 3, "cancel changed the unstaged list");
  assert((await fileCount("staged")) === 2, "cancel changed staged");
  assert((await fileCount("untracked")) === 4, "cancel changed untracked");

  await trigger.click();
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  await page.locator('[data-action="confirm-discard"]').click();
  await waitGone(section("changes"));
  await until(async () => {
    const toast = await page.locator(".git-toast").first().innerText().catch(() => "");
    assert(toast.includes("3 changes discarded"), "unexpected discard-all toast: " + toast);
  }, { timeout: 8000 });
  assert((await fileCount("staged")) === 2, "staged count after discard-all: " + (await fileCount("staged")));
  assert((await fileRow("staged", "docs/architecture.md").count()) === 1, "staged docs/architecture.md lost");
  assert((await fileRow("staged", "src/app/state.ts").count()) === 1, "staged src/app/state.ts lost");
  assert((await fileCount("untracked")) === 4, "untracked changed by tracked discard-all");
  await waitVisible(dirNode("untracked", "docs"));
});

await step("discard all on Untracked asks first, keeps files on cancel and failure, then moves all to Trash", async () => {
  const trigger = section("untracked").locator('[data-action="discard-all"]');
  assert((await trigger.count()) === 1, "untracked section has no discard-all");
  assert((await trigger.innerText()).trim() === "Discard all", "untracked discard-all label: " + (await trigger.innerText()));
  const title = await trigger.getAttribute("title");
  assert(title.includes("untracked files") && title.includes("Trash"), "untracked discard-all title: " + title);
  const dialog = page.locator(".git-discard-dialog");
  await trigger.click();
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  const text = await dialog.innerText();
  assert(text.includes("Move untracked files to the Trash?"), "trash dialog title: " + text.replace(/\n/g, " | "));
  assert(text.includes("4 untracked files"), "untracked count missing: " + text.replace(/\n/g, " | "));
  assert(!text.includes("Staged content is kept") && !text.includes("will be undone"), "untracked-only discard mentions tracked edits: " + text.replace(/\n/g, " | "));
  await page.locator('[data-action="cancel-discard"]').click();
  await dialog.waitFor({ state: "detached", timeout: 4000 });
  assert((await fileCount("untracked")) === 4, "cancel changed untracked");
  assert((await fileCount("staged")) === 2, "cancel changed staged");

  await trigger.click();
  await dialog.waitFor({ state: "visible", timeout: 4000 });
  await page.evaluate(() => {
    window.__lumeMockTrashFail = true;
  });
  await page.locator('[data-action="confirm-discard"]').click();
  await dialog.locator("[data-discard-error]").waitFor({ state: "visible", timeout: 4000 });
  const failure = await dialog.locator("[data-discard-error]").innerText();
  assert(failure.includes("Could not move to the Trash"), "trash failure copy: " + failure);
  assert((await dialog.count()) === 1, "failed discard-all closed the dialog");
  assert((await fileCount("untracked")) === 4, "failed discard-all removed rows");
  assert((await fileCount("staged")) === 2, "failed discard-all changed staged");

  await page.locator('[data-action="confirm-discard"]').click();
  await dialog.waitFor({ state: "detached", timeout: 4000 });
  await waitGone(section("untracked"));
  await until(async () => {
    const toast = await page.locator(".git-toast").first().innerText().catch(() => "");
    assert(toast.includes("4 untracked files moved to the Trash"), "unexpected untracked discard-all toast: " + toast);
  }, { timeout: 8000 });
  assert((await fileCount("staged")) === 2, "staged count changed by untracked discard-all");
  assert((await fileRow("staged", "docs/architecture.md").count()) === 1, "staged docs/architecture.md lost after untracked discard-all");
  assert((await fileRow("staged", "src/app/state.ts").count()) === 1, "staged src/app/state.ts lost after untracked discard-all");
  assert((await section("changes").count()) === 0, "changes section reappeared");
});

await step("toolbar stage-all stages Unstaged and Untracked together and reports the total", async () => {
  await open("diff", "ink", "en");
  await waitVisible(section("staged"));
  await waitVisible(section("changes"));
  await waitVisible(section("untracked"));
  const button = page.locator('[data-action="stage-all-changes"]');
  assert((await button.count()) === 1, "missing stage-all-changes button");
  await until(async () => assert(!(await button.isDisabled()), "stage-all-changes disabled with stageable files"));
  const title = await button.getAttribute("title");
  assert(title.includes("Unstaged") && title.includes("Untracked") && title.includes("atlas"), "stage-all-changes title: " + title);
  const aria = await button.getAttribute("aria-label");
  assert(aria === title, "aria-label does not match tooltip: " + aria);
  await button.click();
  await waitGone(section("changes"));
  await waitGone(section("untracked"));
  await until(async () => {
    assert((await fileCount("staged")) === 9, "staged after cross-section stage-all: " + (await fileCount("staged")));
  });
  await until(async () => {
    const toast = await page.locator(".git-toast").first().innerText().catch(() => "");
    assert(toast.includes("7 files staged"), "stage-all-changes toast: " + toast);
  }, { timeout: 8000 });
  assert((await fileRow("staged", "docs/architecture.md").count()) === 1, "old staged docs/architecture.md lost");
  assert((await fileRow("staged", "src/app/state.ts").count()) === 1, "old staged src/app/state.ts lost");
  const notes = fileRow("staged", "docs/product-notes.md");
  await waitVisible(notes);
  assert((await notes.getAttribute("data-status")) === "added", "untracked staged status: " + (await notes.getAttribute("data-status")));
  for (const rel of ["README.md", "src/app/session.ts", "src/components/Button.tsx", "docs/guide/keyboard.md", "src/components/icons/moon.tsx", "assets/lume-cover.png"]) {
    assert((await fileRow("staged", rel).count()) === 1, "file not staged: " + rel);
  }
  assert(await button.isDisabled(), "stage-all-changes still enabled with nothing to stage");
});

await step("toolbar stage-all leaves conflicted entries untouched", async () => {
  await open("diff", "ink", "en");
  await waitVisible(section("changes"));
  await waitVisible(section("untracked"));
  const clash = {
    path: "/Users/demo/atlas/src/app/conflict.ts",
    relPath: "src/app/conflict.ts",
    status: "conflicted",
    staged: false,
  };
  try {
    await page.evaluate(async (conflicted) => {
      const { api } = await window.__lumeE2e.module("ipc");
      const originalStatus = api.gitStatusAndInfo;
      const originalStage = api.gitStage;
      window.__lumeGitWriteE2e = { originalStatus, originalStage, stageCalls: [] };
      api.gitStatusAndInfo = async (workspacePath) => {
        const snapshot = await originalStatus(workspacePath);
        if (snapshot && workspacePath.replace(/\/+$/, "") === "/Users/demo/atlas") {
          return {
            ...snapshot,
            status: [...snapshot.status.filter((entry) => entry.relPath !== conflicted.relPath), conflicted],
          };
        }
        return snapshot;
      };
      api.gitStage = async (workspacePath, paths) => {
        window.__lumeGitWriteE2e.stageCalls.push({ workspacePath, paths: [...paths] });
        return originalStage(workspacePath, paths);
      };
    }, clash);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("lume:menu", { detail: "refresh" })));
    await until(async () => {
      assert((await fileCount("conflicted")) === 1, "conflicted section did not appear: " + (await fileCount("conflicted")));
      assert((await fileCount("changes")) === 3, "unstaged count changed while injecting conflict");
      assert((await fileCount("untracked")) === 4, "untracked count changed while injecting conflict");
    }, { timeout: 8000 });
    await waitVisible(fileRow("conflicted", "src/app/conflict.ts"));
    assert((await section("conflicted").locator('[data-action="discard-all"]').count()) === 0, "conflicted section has discard-all");
    assert((await section("conflicted").locator('[data-action="stage-all"]').count()) === 0, "conflicted section has stage-all");
    const button = page.locator('[data-action="stage-all-changes"]');
    await until(async () => assert(!(await button.isDisabled()), "stage-all-changes disabled despite stageable files"));
    await button.click();
    await waitGone(section("changes"));
    await waitGone(section("untracked"));
    await until(async () => {
      assert((await fileCount("staged")) === 9, "staged count with conflict: " + (await fileCount("staged")));
    });
    await waitVisible(section("conflicted"));
    const conflictRow = fileRow("conflicted", "src/app/conflict.ts");
    assert((await conflictRow.getAttribute("data-status")) === "conflicted", "conflict status changed");
    assert((await conflictRow.getAttribute("data-staged")) === "false", "conflicted row was staged");
    await until(async () => {
      const calls = await page.evaluate(() => window.__lumeGitWriteE2e?.stageCalls ?? []);
      assert(calls.length === 1, "stage calls: " + calls.length);
      assert(calls[0].workspacePath.replace(/\/+$/, "") === "/Users/demo/atlas", "wrong stage root: " + calls[0].workspacePath);
      assert(calls[0].paths.length === 7, "staged paths: " + JSON.stringify(calls[0].paths));
      assert(!calls[0].paths.includes("src/app/conflict.ts"), "conflicted path was staged");
      for (const rel of ["README.md", "docs/product-notes.md", "src/components/Button.tsx"]) {
        assert(calls[0].paths.includes(rel), "missing stage path: " + rel);
      }
    });
    await until(async () => {
      const toast = await page.locator(".git-toast").first().innerText().catch(() => "");
      assert(toast.includes("7 files staged"), "conflict step toast: " + toast);
    }, { timeout: 8000 });
  } finally {
    await page.evaluate(async () => {
      const saved = window.__lumeGitWriteE2e;
      if (!saved) return;
      const { api } = await window.__lumeE2e.module("ipc");
      api.gitStatusAndInfo = saved.originalStatus;
      api.gitStage = saved.originalStage;
      delete window.__lumeGitWriteE2e;
    });
  }
});

await step("multi-root stage-all targets the repository selected in the commit box", async () => {
  await open("multiroot", "ink", "en");
  await page.locator('.activity-rail button[aria-label="Changes"]').click();
  await page.locator(".git-root-section").first().waitFor({ timeout: 6000 });
  await expandCommitBox();
  await page.locator(".git-commit-box__roots").waitFor({ state: "visible", timeout: 6000 });
  const button = page.locator('[data-action="stage-all-changes"]');
  await until(async () => {
    assert(!(await button.isDisabled()), "multi-root stage-all disabled");
    const title = await button.getAttribute("title");
    assert(title.includes("atlas") && !title.includes("research"), "default stage-all target: " + title);
  });
  const researchChip = page.locator('.git-root-chip[data-root-path="/Users/demo/research"]');
  await researchChip.click();
  await until(async () => {
    assert((await researchChip.getAttribute("aria-selected")) === "true", "research root not selected");
    const title = await button.getAttribute("title");
    assert(title.includes("research") && !title.includes("atlas"), "stage-all target did not follow the commit root: " + title);
    assert((await button.getAttribute("aria-label")).includes("research"), "stage-all aria-label did not follow the commit root");
  });
  await button.click();
  const research = page.locator('.git-root-section[aria-label="research"]');
  await until(async () => {
    assert((await research.locator('.git-section[data-section="changes"]').count()) === 0, "research changes not staged");
    assert((await research.locator('.git-section[data-section="untracked"]').count()) === 0, "research untracked not staged");
    assert((await research.locator('.git-tree__file').count()) === 3, "research staged count: " + (await research.locator('.git-tree__file').count()));
  });
  await until(async () => {
    const toast = await page.locator(".git-toast").first().innerText().catch(() => "");
    assert(toast.includes("2 files staged"), "multi-root stage-all toast: " + toast);
  }, { timeout: 8000 });
  const atlas = page.locator('.git-root-section[aria-label="atlas"]');
  assert((await atlas.locator('.git-section[data-section="changes"] .git-tree__file').count()) === 3, "atlas changes were staged too");
  assert((await atlas.locator('.git-section[data-section="untracked"] .git-tree__file').count()) === 4, "atlas untracked were staged too");
  assert((await atlas.locator('.git-section[data-section="staged"] .git-tree__file').count()) === 2, "atlas staged count changed");
});

await open("diff", "ink", "en");
await page.setViewportSize({ width: 980, height: 620 });
await frames(page);

await step("no horizontal overflow at 980px and zero console errors", async () => {
  await noOverflow("paper app at 980px");
  assert(errors.length === 0, "console errors: " + JSON.stringify(errors.slice(0, 8)));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
const failed = results.filter((result) => !result.ok);
await browser.close();
if (failed.length > 0 || errors.length > 0) process.exitCode = 1;
