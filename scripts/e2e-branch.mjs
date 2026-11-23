import { chromium } from "playwright";

/**
 * Title-bar branch switcher e2e (task-33).
 *
 * Covers:
 *  - the existing branch chip opens the switcher popover (not the Git panel)
 *  - Recent / Local / Remote sections, current check, upstream and ahead/behind
 *    hints, search filtering
 *  - dirty worktree rejection with an inline error, popover stays open
 *  - successful local checkout, remote checkout through a created local
 *    tracking branch, chip updates and the localized toast
 *  - keyboard ArrowUp/Down/Enter/Escape and click-outside closing
 *  - multi-root group note (first git root)
 *  - ink + paper, 1440 + 980, no horizontal overflow, zero console errors
 */

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const results = [];
const errors = [];

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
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

async function open(theme, lang, scene) {
  const url = base + "/?theme=" + theme + "&lang=" + lang + (scene ? "&scene=" + scene : "");
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForTimeout(1800);
}

async function shot(name) {
  await page.screenshot({ path: ".screenshots/" + name + ".png" });
}

const chip = () => page.locator(".ws-branch-chip");
const pop = () => page.locator(".branch-pop");
const chipName = async () => (await chip().innerText()).trim();

async function openPopover() {
  if ((await pop().count()) > 0) return;
  await chip().click();
  await pop().waitFor({ state: "visible", timeout: 6000 });
  await page.waitForTimeout(350);
}

async function closePopover() {
  if ((await pop().count()) === 0) return;
  await page.keyboard.press("Escape");
  await pop().waitFor({ state: "detached", timeout: 4000 });
  await page.waitForTimeout(120);
}

async function noOverflow(label) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, label + " has horizontal overflow: " + overflow);
  const box = await pop().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  assert(box.left >= 0 && box.right <= box.vw + 1, label + " popover overflows sideways: " + JSON.stringify(box));
  assert(box.top >= 0 && box.bottom <= box.vh + 1, label + " popover overflows vertically: " + JSON.stringify(box));
  const clipped = await page.locator(".branch-row__label").evaluateAll((labels) =>
    labels.map((label) => label.scrollWidth - label.clientWidth).filter((delta) => delta > 2),
  );
  assert(clipped.length === 0, label + " clips branch names: " + JSON.stringify(clipped));
}

// ---------------------------------------------------------------------------
// 1. Ink / English: structure, hints, search
// ---------------------------------------------------------------------------

await open("ink", "en", "docs");

await step("branch chip opens the branch switcher popover instead of the Git panel", async () => {
  assert((await chip().count()) === 1, "branch chip is missing from the title bar");
  assert((await chipName()).includes("feat/lume-v1"), "chip branch: " + (await chipName()));
  assert(
    (await page.locator('.titlebar .ws-branch-chip [aria-expanded="true"]').count()) === 0,
    "chip claims to be expanded before the click",
  );
  await chip().click();
  await pop().waitFor({ state: "visible", timeout: 6000 });
  await page.waitForTimeout(400);
  assert((await pop().getAttribute("role")) === "dialog", "popover is not a dialog");
  // The chip must no longer jump to the Git sidebar view.
  const gitPaneHidden = await page.evaluate(() => {
    const panes = document.querySelectorAll(".sidebar-stack > div");
    return panes[1] ? panes[1].hasAttribute("hidden") : true;
  });
  assert(gitPaneHidden, "branch chip opened the Git panel instead of the popover");
  assert((await chip().getAttribute("aria-expanded")) === "true", "chip is not marked expanded");
});

await step("popover renders Recent / Local / Remote, the current check and branch hints", async () => {
  const sections = await page
    .locator(".branch-pop__section-title span:first-child")
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? "").trim()));
  assert(sections.includes("Recent"), "Recent section missing: " + JSON.stringify(sections));
  assert(sections.includes("Local"), "Local section missing: " + JSON.stringify(sections));
  assert(sections.includes("Remote"), "Remote section missing: " + JSON.stringify(sections));

  const current = page.locator(
    '.branch-row[data-branch-section="local"][data-branch-name="feat/lume-v1"]',
  );
  assert((await current.count()) === 1, "current branch row missing");
  assert((await current.getAttribute("data-branch-current")) === "true", "current flag missing");
  assert((await current.getAttribute("aria-selected")) === "true", "current row not selected");
  assert(
    (await current.locator(".branch-row__current").innerText()).trim() === "Current",
    "Current badge text: " + (await current.innerText()),
  );
  assert((await current.locator(".branch-row__check svg").count()) === 1, "current row has no check");
  assert(
    (await current.locator(".branch-row__meta").innerText()).includes("origin/feat/lume-v1"),
    "upstream hint missing: " + (await current.locator(".branch-row__meta").innerText()),
  );
  assert(
    (await current.locator(".branch-row__counts").innerText()).includes("2"),
    "ahead hint missing: " + (await current.locator(".branch-row__counts").innerText()),
  );

  const remote = page.locator(
    '.branch-row[data-branch-section="remote"][data-branch-name="origin/release/1.2"]',
  );
  assert((await remote.count()) === 1, "remote branch row missing");
  assert((await remote.getAttribute("data-branch-remote")) === "true", "remote flag missing");
  assert((await remote.locator(".branch-row__icon svg").count()) === 1, "remote row has no icon");

  const searchFocused = await page
    .locator(".branch-pop__input")
    .evaluate((element) => document.activeElement === element);
  assert(searchFocused, "search field is not focused when the popover opens");
});

await step("search filters local and remote branches", async () => {
  const search = page.locator(".branch-pop__input");
  await search.fill("main");
  await page.waitForTimeout(250);
  const names = await page
    .locator(".branch-row")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-branch-name")));
  assert(names.length > 0, "search returned no rows");
  assert(names.every((name) => (name ?? "").toLowerCase().includes("main")), "search leaked other rows: " + JSON.stringify(names));
  assert(names.includes("main"), "local main missing from search: " + JSON.stringify(names));
  assert(names.includes("origin/main"), "remote origin/main missing from search: " + JSON.stringify(names));

  await search.fill("release");
  await page.waitForTimeout(250);
  assert(
    (await page.locator(".branch-row").count()) === 1,
    "release search should match exactly one branch",
  );

  await search.fill("zzz-no-branch");
  await page.waitForTimeout(250);
  assert(
    (await page.locator(".branch-pop__state").innerText()).trim().length > 0,
    "empty search state is missing",
  );
  await search.fill("");
  await page.waitForTimeout(250);
});

await step("dirty worktree keeps the popover open with a friendly inline error", async () => {
  await page
    .locator('.branch-row[data-branch-section="local"][data-branch-name="main"]')
    .click();
  const error = page.locator("[data-branch-error]");
  await error.waitFor({ state: "visible", timeout: 6000 });
  const text = (await error.innerText()).trim();
  assert(text.includes("uncommitted changes"), "dirty error text: " + text);
  assert((await pop().count()) === 1, "popover closed after the dirty rejection");
  assert(
    (await chipName()).includes("feat/lume-v1"),
    "chip changed despite the dirty rejection: " + (await chipName()),
  );
  await shot("e2e-branch-dirty-ink");
  await error.waitFor({ state: "detached", timeout: 2000 }).catch(() => {});
});

await step("keyboard ArrowDown / ArrowUp moves the active row", async () => {
  await page.locator(".branch-pop__input").focus();
  const before = await page.locator(".branch-row.is-active").getAttribute("data-branch-name");
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(120);
  const afterDown = await page.locator(".branch-row.is-active").getAttribute("data-branch-name");
  assert(before !== afterDown, "ArrowDown did not move the active row");
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(120);
  const afterUp = await page.locator(".branch-row.is-active").getAttribute("data-branch-name");
  assert(afterUp === before, "ArrowUp did not return to the previous row");
});

// ---------------------------------------------------------------------------
// 2. Checkout a local branch, then a remote branch
// ---------------------------------------------------------------------------

await step("local checkout updates the chip and shows the switched toast", async () => {
  await page.evaluate(() => window.__lumeMockCleanWorktree?.());
  await page.locator(".branch-pop__input").fill("main");
  await page.waitForTimeout(250);
  await page
    .locator('.branch-row[data-branch-section="local"][data-branch-name="main"]')
    .click();
  await pop().waitFor({ state: "detached", timeout: 6000 });
  const toast = page.locator("[data-branch-toast]");
  await toast.waitFor({ state: "visible", timeout: 6000 });
  assert(
    (await toast.innerText()).trim() === "Switched to main",
    "toast text: " + (await toast.innerText()),
  );
  await page.waitForFunction(
    () => document.querySelector(".ws-branch-chip__name")?.textContent?.trim() === "main",
    null,
    { timeout: 8000 },
  );
  assert((await chipName()).includes("main"), "chip did not update: " + (await chipName()));
  await shot("e2e-branch-switched-ink");
});

await step("remote branch checkout creates a local tracking branch", async () => {
  await openPopover();
  await page.locator(".branch-pop__input").fill("release");
  await page.waitForTimeout(250);
  await page
    .locator('.branch-row[data-branch-section="remote"][data-branch-name="origin/release/1.2"]')
    .click();
  await pop().waitFor({ state: "detached", timeout: 6000 });
  await page.waitForFunction(
    () => document.querySelector(".ws-branch-chip__name")?.textContent?.trim() === "release/1.2",
    null,
    { timeout: 8000 },
  );
  await openPopover();
  const local = page.locator(
    '.branch-row[data-branch-section="local"][data-branch-name="release/1.2"]',
  );
  assert((await local.count()) === 1, "local tracking branch was not created");
  assert((await local.getAttribute("data-branch-current")) === "true", "new local branch is not current");
  assert(
    (await local.locator(".branch-row__meta").innerText()).includes("origin/release/1.2"),
    "upstream hint missing on the tracking branch",
  );
});

await step("keyboard Enter checks out the searched branch", async () => {
  await page.locator(".branch-pop__input").fill("hotfix");
  await page.waitForTimeout(250);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await pop().waitFor({ state: "detached", timeout: 6000 });
  await page.waitForFunction(
    () => document.querySelector(".ws-branch-chip__name")?.textContent?.trim() === "hotfix/titlebar",
    null,
    { timeout: 8000 },
  );
});

await step("Escape and a click outside close the popover", async () => {
  await openPopover();
  await page.keyboard.press("Escape");
  await pop().waitFor({ state: "detached", timeout: 4000 });
  assert(await chip().evaluate((element) => document.activeElement === element), "chip did not regain focus");
  await openPopover();
  await page.locator(".titlebar__search").click();
  await pop().waitFor({ state: "detached", timeout: 4000 });
});

// ---------------------------------------------------------------------------
// 3. Multi-root note
// ---------------------------------------------------------------------------

await step("multi-root groups note the first git root in the popover", async () => {
  await open("ink", "en", "multiroot");
  await openPopover();
  const note = page.locator(".branch-pop__root");
  assert((await note.count()) === 1, "multi-root note is missing");
  assert((await note.innerText()).includes("atlas"), "note does not name the root: " + (await note.innerText()));
  await noOverflow("multiroot popover at 1440px");
  await shot("e2e-branch-multiroot-ink");
  await closePopover();
});

// ---------------------------------------------------------------------------
// 4. Screenshots: ink/paper at 1440 and 980
// ---------------------------------------------------------------------------

await step("ink screenshots at 1440 and 980 have no overflow", async () => {
  await open("ink", "en", "docs");
  await openPopover();
  await noOverflow("ink popover at 1440px");
  await shot("e2e-branch-open-ink-1440");
  await page.setViewportSize({ width: 980, height: 620 });
  await page.waitForTimeout(500);
  await noOverflow("ink popover at 980px");
  await shot("e2e-branch-open-ink-980");
  await closePopover();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);
});

await step("paper/zh popover localizes and stays inside 980px", async () => {
  await open("paper", "zh", "docs");
  await openPopover();
  const current = page.locator(".branch-row.is-current").first();
  assert(
    (await current.locator(".branch-row__current").innerText()).trim() === "当前",
    "zh Current badge: " + (await current.innerText()),
  );
  const labels = await page
    .locator(".branch-pop__section-title span:first-child")
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? "").trim()));
  assert(labels.includes("最近"), "zh Recent section missing: " + JSON.stringify(labels));
  assert(labels.includes("本地"), "zh Local section missing: " + JSON.stringify(labels));
  assert(labels.includes("远端"), "zh Remote section missing: " + JSON.stringify(labels));
  await noOverflow("paper popover at 1440px");
  await shot("e2e-branch-open-paper-1440");
  await page.setViewportSize({ width: 980, height: 620 });
  await page.waitForTimeout(500);
  await noOverflow("paper popover at 980px");
  await shot("e2e-branch-open-paper-980");
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("zero console errors", async () => {
  assert(errors.length === 0, "console errors: " + JSON.stringify(errors.slice(0, 8)));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
const failed = results.filter((result) => !result.ok);
await browser.close();
if (failed.length > 0 || errors.length > 0) process.exitCode = 1;
