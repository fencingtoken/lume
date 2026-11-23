import { chromium } from "playwright";

/**
 * Git history commit menu + diff navigation e2e.
 *
 * Covers:
 *  - history commit rows suppress the native menu and open the Lume Menu
 *  - right-click and hover kebab share the same menu
 *  - clipboard copy for hash / short hash / message / author+date / unified diff
 *  - commit detail header copy actions
 *  - diff split divider drag, reset and persisted ratio
 *  - previous/next change navigation (buttons + Alt+Arrow) in split and unified
 *  - ink + paper screenshots, zero console errors
 */

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const results = [];
const errors = [];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function open(scene, theme, lang) {
  await page.goto(`${base}/?scene=${scene}&theme=${theme}&lang=${lang}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1800);
}

async function clipboard() {
  return page.evaluate(() => window.__lumeClipboard ?? []);
}

async function lastClipboard() {
  const items = await clipboard();
  return items.length ? items[items.length - 1] : null;
}

async function menuText() {
  return page.locator(".lm-menu").first().innerText();
}

async function closeMenu() {
  if (await page.locator(".lm-menu").count()) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
  }
}

async function historyPanel() {
  await page.locator(".git-tabs .lm-segmented__item", { hasText: /History|历史/ }).first().click();
  await page.locator(".git-commit").first().waitFor({ timeout: 6000 });
  await page.waitForTimeout(350);
}

async function openCommitMenu(row) {
  await row.click({ button: "right" });
  await page.locator(".lm-menu").first().waitFor({ timeout: 3000 });
  await page.waitForTimeout(180);
}

async function clickMenu(label) {
  await page.locator(".lm-menu__item", { hasText: label }).first().click();
  await page.waitForTimeout(280);
}

async function waitForDiff() {
  await page.locator(".diff-surface .cm-editor").first().waitFor({ timeout: 8000 });
  await page.waitForTimeout(500);
}

async function paneWidths() {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll(".diff-surface.is-split .cm-mergeViewEditor")).map((el) =>
      Math.round(el.getBoundingClientRect().width),
    ),
  );
}

async function dragSplit(deltaX) {
  const handle = page.locator(".diff-split-handle").first();
  const box = await handle.boundingBox();
  assert(box, "split handle has no box");
  const startX = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 160);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(450);
}

// ---------------------------------------------------------------------------
// 1. Commit history menu, ink theme, English
// ---------------------------------------------------------------------------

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

await open("commit", "ink", "en");

await step("history tab lists commit rows with a hidden hover kebab", async () => {
  await historyPanel();
  const count = await page.locator(".git-commit").count();
  assert(count >= 2, "expected several commits, got " + count);
  const more = page.locator(".git-commit__more").first();
  const before = await more.evaluate((el) => getComputedStyle(el).opacity);
  assert(before === "0", "kebab should be hidden until hover, opacity=" + before);
  await page.locator(".git-commit").first().hover();
  await page.waitForTimeout(280);
  const after = await more.evaluate((el) => getComputedStyle(el).opacity);
  assert(after === "1", "kebab should appear on hover, opacity=" + after);
});

let firstCommitId = "";

await step("right-click opens the Lume commit menu and suppresses the native one", async () => {
  const row = page.locator(".git-commit").first();
  firstCommitId = await row.getAttribute("data-commit-id");
  assert(firstCommitId && firstCommitId.length === 40, "bad commit id: " + firstCommitId);

  await openCommitMenu(row);
  const prevented = await page.evaluate(() => {
    const target = document.querySelector(".git-commit");
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 220,
      clientY: 260,
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert(prevented, "commit row did not preventDefault the contextmenu event");
  await page.locator(".lm-menu").first().waitFor({ timeout: 3000 });
  await page.waitForTimeout(200);

  const text = await menuText();
  for (const label of [
    "Open commit",
    "Copy commit hash",
    "Copy short hash",
    "Copy commit message",
    "Copy author and date",
    "Copy unified diff",
  ]) {
    assert(text.includes(label), "menu is missing '" + label + "': " + text.replace(/\n/g, " | "));
  }
  await page.waitForTimeout(450);
  await page.screenshot({ path: ".screenshots/e2e-git-menu-ink.png" });
  await closeMenu();
});

await step("menu is keyboard accessible (ArrowDown highlights, Escape closes)", async () => {
  await openCommitMenu(page.locator(".git-commit").first());
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(220);
  const active = await page.locator(".lm-menu__item.is-active").count();
  assert(active === 1, "expected one highlighted menu item, got " + active);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  assert((await page.locator(".lm-menu").count()) === 0, "Escape did not close the menu");
});

await step("copies the full commit hash", async () => {
  await openCommitMenu(page.locator(".git-commit").first());
  await clickMenu("Copy commit hash");
  assert((await lastClipboard()) === firstCommitId, "clipboard hash mismatch");
  const toast = await page.locator(".git-toast").first().innerText();
  assert(/hash/i.test(toast), "expected hash toast, got " + toast);
});

await step("copies the 7-character short hash", async () => {
  await openCommitMenu(page.locator(".git-commit").first());
  await clickMenu("Copy short hash");
  assert((await lastClipboard()) === firstCommitId.slice(0, 7), "clipboard short hash mismatch");
});

await step("copies the commit message", async () => {
  const row = page.locator(".git-commit").first();
  const summary = (await row.locator(".git-commit__summary").innerText()).trim();
  await openCommitMenu(row);
  await clickMenu("Copy commit message");
  assert((await lastClipboard()) === summary, "clipboard message mismatch: " + (await lastClipboard()));
});

await step("copies author and date", async () => {
  await openCommitMenu(page.locator(".git-commit").first());
  await clickMenu("Copy author and date");
  const text = await lastClipboard();
  assert(text.includes("Mira Chen"), "missing author: " + text);
  assert(text.includes("<mira@lume.local>"), "missing email: " + text);
  assert(text.includes(" · "), "missing date separator: " + text);
});

await step("copies a unified diff from the mocked commit", async () => {
  const before = (await clipboard()).length;
  await openCommitMenu(page.locator(".git-commit").first());
  await page.locator(".lm-menu__item", { hasText: "Copy unified diff" }).first().click();
  await page.waitForFunction(
    (count) => (window.__lumeClipboard?.length ?? 0) > count,
    before,
    { timeout: 8000 },
  );
  await page.waitForTimeout(250);
  const patch = await lastClipboard();
  assert(patch, "clipboard is empty");
  assert(patch.startsWith("commit " + firstCommitId), "patch header mismatch: " + patch.slice(0, 80));
  assert(patch.includes("diff --git a/"), "patch has no diff --git header");
  assert(/@@ -\d+,\d+ \+\d+,\d+ @@/.test(patch), "patch has no hunk header");
  const toast = await page.locator(".git-toast").first().innerText();
  assert(toast === "Copied", "expected Copied toast, got " + toast);
});

await step("hover kebab opens the same menu", async () => {
  const row = page.locator(".git-commit").first();
  await row.hover();
  await page.waitForTimeout(220);
  await page.locator(".git-commit__more").first().click();
  await page.locator(".lm-menu").first().waitFor({ timeout: 3000 });
  const text = await menuText();
  assert(text.includes("Open commit") && text.includes("Copy unified diff"), "kebab menu items missing");
  await closeMenu();
});

await step("row click still opens the commit and filter still narrows rows", async () => {
  const filter = page.locator(".git-history__filter input");
  await filter.fill("perf");
  await page.waitForTimeout(350);
  assert((await page.locator(".git-commit").count()) === 1, "filter did not narrow the list");
  await filter.fill("");
  await page.waitForTimeout(350);

  const second = page.locator(".git-commit").nth(1);
  const secondId = await second.getAttribute("data-commit-id");
  await second.click();
  await page.waitForTimeout(900);
  const labels = await page.locator(".tabbar__label").allInnerTexts();
  assert(labels.some((label) => label.includes(secondId.slice(0, 7))), "commit tab not opened: " + JSON.stringify(labels));
});

await step("ArrowDown moves focus between commit rows", async () => {
  const first = page.locator(".git-commit").first();
  await first.focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(200);
  const activeId = await page.evaluate(() => document.activeElement?.getAttribute("data-commit-id") ?? "");
  const expected = await page.locator(".git-commit").nth(1).getAttribute("data-commit-id");
  assert(activeId === expected, "ArrowDown focus mismatch");
});

await step("existing changes-row context menu still works", async () => {
  await page.locator(".git-tabs .lm-segmented__item", { hasText: /Changes|变更/ }).first().click();
  await page.locator(".git-row").first().waitFor({ timeout: 5000 });
  const prevented = await page.evaluate(() => {
    const target = document.querySelector(".git-row");
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 200,
      clientY: 240,
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert(prevented, "changes row did not preventDefault the contextmenu event");
  await page.locator(".lm-menu").first().waitFor({ timeout: 3000 });
  const text = await menuText();
  assert(text.includes("Open diff"), "changes menu lost Open diff: " + text.replace(/\n/g, " | "));
  assert(text.includes("Copy relative path"), "changes menu lost Copy relative path");
  await closeMenu();
});

// ---------------------------------------------------------------------------
// 2. Commit detail header copy actions
// ---------------------------------------------------------------------------

await step("commit detail header copies hash, message and diff", async () => {
  await page.locator(".tabbar__tab", { hasText: firstCommitId.slice(0, 7) }).first().click();
  await page.waitForTimeout(700);
  const actions = page.locator(".commit-head__actions button");
  assert((await actions.count()) === 3, "expected 3 header copy actions");

  await actions.nth(0).click();
  await page.waitForTimeout(260);
  assert((await lastClipboard()) === firstCommitId, "header hash copy mismatch");

  await actions.nth(1).click();
  await page.waitForTimeout(260);
  const message = await lastClipboard();
  assert(message.startsWith("feat:"), "header message copy mismatch: " + message);

  const before = (await clipboard()).length;
  await actions.nth(2).click();
  await page.waitForFunction(
    (count) => (window.__lumeClipboard?.length ?? 0) > count,
    before,
    { timeout: 8000 },
  );
  await page.waitForTimeout(250);
  const patch = await lastClipboard();
  assert(patch.includes("diff --git a/"), "header diff copy missing diff header");
  assert((await page.locator(".commit-diff__actions .diff-nav__count").innerText()).match(/\d+\/\d+/), "commit nav count missing");
});

// ---------------------------------------------------------------------------
// 3. Diff split divider and change navigation (ink, 980px)
// ---------------------------------------------------------------------------

await open("diff", "ink", "en");
await page.setViewportSize({ width: 980, height: 620 });
await page.waitForTimeout(600);
await waitForDiff();

await step("split divider drags to a custom width and persists it", async () => {
  const before = await paneWidths();
  assert(before.length === 2, "expected two split panes, got " + before.length);
  await dragSplit(150);
  const after = await paneWidths();
  assert(after[0] - before[0] > 80, "left pane did not grow: " + JSON.stringify({ before, after }));
  const ratio = Number(await page.evaluate(() => localStorage.getItem("lume.git.splitRatio")));
  assert(ratio > 0.55 && ratio <= 0.75, "unexpected stored ratio " + ratio);
  const selection = await page.evaluate(() => String(window.getSelection()));
  assert(selection === "", "dragging selected text: " + selection);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, "horizontal overflow at 980px: " + overflow);
});

await step("double-click resets the split to 50/50", async () => {
  await page.locator(".diff-split-handle").first().dblclick();
  await page.waitForTimeout(450);
  const widths = await paneWidths();
  assert(Math.abs(widths[0] - widths[1]) <= 3, "reset is not 50/50: " + JSON.stringify(widths));
  const ratio = Number(await page.evaluate(() => localStorage.getItem("lume.git.splitRatio")));
  assert(Math.abs(ratio - 0.5) < 0.001, "stored ratio after reset: " + ratio);
});

await step("split divider clamps between 25% and 75%", async () => {
  await dragSplit(650);
  const wide = await paneWidths();
  const wideShare = wide[0] / (wide[0] + wide[1]);
  assert(wideShare <= 0.7505 && wideShare > 0.73, "max clamp failed: " + wideShare);
  await dragSplit(-900);
  const narrow = await paneWidths();
  const narrowShare = narrow[0] / (narrow[0] + narrow[1]);
  assert(narrowShare >= 0.2495 && narrowShare < 0.27, "min clamp failed: " + narrowShare);
  await page.locator(".diff-split-handle").first().dblclick();
  await page.waitForTimeout(400);
});

await step("split ratio survives a tab switch", async () => {
  await dragSplit(110);
  const dragged = await paneWidths();
  const share = dragged[0] / (dragged[0] + dragged[1]);
  assert(share > 0.55, "drag did not widen the left pane: " + share);

  await page.locator(".tabbar__tab", { hasText: "architecture.md" }).first().click();
  await page.waitForTimeout(900);
  await page.locator(".tabbar__tab", { hasText: "README.md" }).first().click();
  await page.waitForTimeout(500);
  await waitForDiff();
  const restored = await paneWidths();
  const restoredShare = restored[0] / (restored[0] + restored[1]);
  assert(Math.abs(restoredShare - share) < 0.03, "ratio changed across tabs: " + share + " -> " + restoredShare);
});

await step("split ratio is restored after a reload", async () => {
  const stored = Number(await page.evaluate(() => localStorage.getItem("lume.git.splitRatio")));
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  await waitForDiff();
  const restored = await paneWidths();
  const share = restored[0] / (restored[0] + restored[1]);
  assert(Math.abs(share - stored) < 0.03, "ratio not restored after reload: " + stored + " -> " + share);
});

await step("next/previous change buttons update the count and scroll the diff", async () => {
  const countText = await page.locator(".diff-nav__count").first().innerText();
  const total = Number(countText.split("/")[1]);
  assert(total >= 2, "expected at least two changes, got " + countText);
  const prev = page.locator(".diff-nav button").first();
  const next = page.locator(".diff-nav button").last();
  assert(await prev.isDisabled(), "prev should start disabled");

  await next.click();
  await page.waitForTimeout(350);
  assert((await page.locator(".diff-nav__count").first().innerText()) === "1/" + total, "count after first next");
  await next.click();
  await page.waitForTimeout(600);
  assert((await page.locator(".diff-nav__count").first().innerText()) === total + "/" + total, "count at end");
  assert(await next.isDisabled(), "next should be disabled at the last change");
  const scrollTop = await page
    .locator(".diff-surface .cm-mergeView")
    .first()
    .evaluate((el) => el.scrollTop);
  assert(scrollTop > 0, "diff did not scroll to the last change: " + scrollTop);

  await prev.click();
  await page.waitForTimeout(400);
  assert((await page.locator(".diff-nav__count").first().innerText()) === total - 1 + "/" + total, "count after prev");
});

await step("Alt+Arrow navigates changes without scrolling the page", async () => {
  const total = Number((await page.locator(".diff-nav__count").first().innerText()).split("/")[1]);
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForTimeout(400);
  assert((await page.locator(".diff-nav__count").first().innerText()) === total + "/" + total, "Alt+ArrowDown count");
  await page.keyboard.press("Alt+ArrowUp");
  await page.waitForTimeout(400);
  assert((await page.locator(".diff-nav__count").first().innerText()) === total - 1 + "/" + total, "Alt+ArrowUp count");
  const pageScroll = await page.evaluate(() => window.scrollY);
  assert(pageScroll <= 4, "page scrolled unexpectedly: " + pageScroll);
  await page.screenshot({ path: ".screenshots/e2e-git-diff-nav-ink.png" });
});

await step("unified mode navigation scrolls its own scroller", async () => {
  await page.locator(".diff-head__actions .lm-segmented__item", { hasText: "Unified" }).click();
  await page.waitForTimeout(900);
  const countText = await page.locator(".diff-nav__count").first().innerText();
  const total = Number(countText.split("/")[1]);
  assert(total >= 2, "unified changes missing: " + countText);
  const next = page.locator(".diff-nav button").last();
  await next.click();
  await page.waitForTimeout(350);
  await next.click();
  await page.waitForTimeout(650);
  const scrollTop = await page.locator(".diff-surface .cm-scroller").first().evaluate((el) => el.scrollTop);
  assert(scrollTop > 0, "unified diff did not scroll: " + scrollTop);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, "unified horizontal overflow at 980px: " + overflow);
  await page.screenshot({ path: ".screenshots/e2e-git-diff-unified-ink.png" });
});

// ---------------------------------------------------------------------------
// 4. Paper theme + zh labels
// ---------------------------------------------------------------------------

await open("commit", "paper", "zh");
await page.setViewportSize({ width: 980, height: 620 });
await page.waitForTimeout(900);

await step("paper theme commit menu renders with zh labels", async () => {
  await historyPanel();
  await openCommitMenu(page.locator(".git-commit").first());
  const text = await menuText();
  for (const label of ["打开提交", "复制提交哈希", "复制短哈希", "复制提交信息", "复制作者与时间", "复制统一 Diff"]) {
    assert(text.includes(label), "zh menu missing '" + label + "': " + text.replace(/\n/g, " | "));
  }
  const box = await page.locator(".lm-menu").first().boundingBox();
  const viewport = page.viewportSize();
  assert(box && viewport && box.x >= 0 && box.y >= 0, "menu is off-screen");
  assert(box.x + box.width <= viewport.width + 1, "menu overflows horizontally at 980px");
  assert(box.y + box.height <= viewport.height + 1, "menu overflows vertically at 980px");
  await page.waitForTimeout(450);
  await page.screenshot({ path: ".screenshots/e2e-git-menu-paper.png" });
  await closeMenu();
});

await step("paper theme diff navigation works at 980px", async () => {
  await open("diff", "paper", "zh");
  await page.setViewportSize({ width: 980, height: 620 });
  await page.waitForTimeout(600);
  // The previous step switched the persisted mode to unified; go back to split
  // so the scroll target is the merge view.
  await page.locator(".diff-head__actions .lm-segmented__item").first().click();
  await page.waitForTimeout(900);
  await waitForDiff();
  const next = page.locator(".diff-nav button").last();
  const total = Number((await page.locator(".diff-nav__count").first().innerText()).split("/")[1]);
  assert(total >= 2, "paper diff has too few changes: " + total);
  await next.click();
  await page.waitForTimeout(350);
  await next.click();
  await page.waitForTimeout(650);
  const scrollTop = await page
    .locator(".diff-surface .cm-mergeView")
    .first()
    .evaluate((el) => el.scrollTop);
  assert(scrollTop > 0, "paper diff did not scroll: " + scrollTop);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, "paper diff horizontal overflow at 980px: " + overflow);
  await page.screenshot({ path: ".screenshots/e2e-git-diff-nav-paper.png" });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
const failed = results.filter((result) => !result.ok);
await browser.close();
if (failed.length > 0 || errors.length > 0) process.exitCode = 1;
