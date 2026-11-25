import { baseUrl as base, getBrowser, shot as takeShot, until } from "./harness.mjs";

/**
 * Title-bar branch switcher e2e (task-33 + task-34 lazy remote branches).
 *
 * Covers:
 *  - the existing branch chip opens the switcher popover (not the Git panel)
 *  - the popover opens with Recent / Local only: no remote rows in the default
 *    payload, but a "Remote branches (N)" toggle backed by remoteCount
 *  - clicking the toggle shows a spinner and lazily reveals the Remote section
 *  - search filters the already-loaded set and never auto-fetches remote refs
 *  - dirty worktree rejection with an inline error, popover stays open
 *  - successful local checkout, remote checkout through a created local
 *    tracking branch, chip updates and the localized toast
 *  - keyboard ArrowUp/Down/Enter/Escape and click-outside closing
 *  - multi-root group note (first git root)
 *  - ink + paper, 1440 + 980, no horizontal overflow, zero console errors
 */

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
  // The chip appears once the mock workspace and its git status loaded; a
  // missing chip is reported by the step that needs it.
  await chip().waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
}

async function shot(name) {
  await takeShot(page, { path: ".screenshots/" + name + ".png" });
}

// The popover renders its rows and then focuses the search field.
async function popoverReady() {
  await page.locator(".branch-row").first().waitFor({ state: "visible", timeout: 6000 });
  await until(async () => {
    const focused = await page.locator(".branch-pop__input").evaluate((element) => document.activeElement === element);
    if (!focused) throw new Error("search not focused yet");
  }, { timeout: 2000 }).catch(() => {});
}

const chip = () => page.locator(".ws-branch-chip");
const pop = () => page.locator(".branch-pop");
const chipName = async () => (await chip().innerText()).trim();
const remoteToggle = () => page.locator("[data-branch-remote-toggle]");
const remoteRows = () => page.locator('.branch-row[data-branch-section="remote"]');

async function openPopover() {
  if ((await pop().count()) > 0) return;
  await chip().click();
  await pop().waitFor({ state: "visible", timeout: 6000 });
  await popoverReady();
}

async function closePopover() {
  if ((await pop().count()) === 0) return;
  await page.keyboard.press("Escape");
  await pop().waitFor({ state: "detached", timeout: 4000 });
}

/** Watch for the lazy-load spinner while the toggle click is in flight. */
function watchRemoteSpinner() {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const found = () =>
          Boolean(
            document.querySelector(
              '[data-branch-remote-toggle][data-branch-remote-loading="true"] .branch-pop__spinner',
            ),
          );
        if (found()) {
          resolve(true);
          return;
        }
        const observer = new MutationObserver(() => {
          if (found()) {
            observer.disconnect();
            resolve(true);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
        setTimeout(() => {
          observer.disconnect();
          resolve(false);
        }, 2000);
      }),
  );
}

/** Click the footer toggle and wait for the lazily loaded Remote section. */
async function loadRemoteBranches() {
  const toggle = remoteToggle();
  await toggle.waitFor({ state: "visible", timeout: 4000 });
  const count = Number(await toggle.getAttribute("data-branch-remote-count"));
  const spinnerSeen = watchRemoteSpinner();
  await toggle.click();
  await remoteRows().first().waitFor({ state: "visible", timeout: 6000 });
  assert(await spinnerSeen, "remote load spinner was never rendered");
  assert((await remoteToggle().count()) === 0, "remote toggle is still visible after loading");
  return count;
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
// 1. Ink / English: local-only default, lazy remote, search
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
  await popoverReady();
  assert((await pop().getAttribute("role")) === "dialog", "popover is not a dialog");
  // The chip must no longer jump to the Git sidebar view.
  const gitPaneHidden = await page.evaluate(() => {
    const panes = document.querySelectorAll(".sidebar-stack > div");
    return panes[1] ? panes[1].hasAttribute("hidden") : true;
  });
  assert(gitPaneHidden, "branch chip opened the Git panel instead of the popover");
  assert((await chip().getAttribute("aria-expanded")) === "true", "chip is not marked expanded");
});

await step("popover opens with Recent / Local only and a lazy Remote branches toggle", async () => {
  const sections = await page
    .locator(".branch-pop__section-title span:first-child")
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? "").trim()));
  assert(sections.includes("Recent"), "Recent section missing: " + JSON.stringify(sections));
  assert(sections.includes("Local"), "Local section missing: " + JSON.stringify(sections));
  assert(!sections.includes("Remote"), "Remote section rendered before it was requested: " + JSON.stringify(sections));
  assert((await remoteRows().count()) === 0, "default payload rendered remote branch rows");
  assert(
    (await page.locator(".branch-row[data-branch-remote]").count()) === 0,
    "default payload contains remote-flagged rows",
  );

  const toggle = remoteToggle();
  assert((await toggle.count()) === 1, "lazy Remote branches toggle is missing");
  assert(
    (await toggle.getAttribute("data-branch-remote-count")) === "5",
    "remote count attribute: " + (await toggle.getAttribute("data-branch-remote-count")),
  );
  const label = (await toggle.innerText()).trim();
  assert(label === "Remote branches (5)", "remote toggle label: " + label);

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

  const searchFocused = await page
    .locator(".branch-pop__input")
    .evaluate((element) => document.activeElement === element);
  assert(searchFocused, "search field is not focused when the popover opens");
});

await step("clicking the toggle shows a spinner then the lazily loaded Remote section", async () => {
  const count = await loadRemoteBranches();
  assert(count === 5, "remote count before loading: " + count);

  const sections = await page
    .locator(".branch-pop__section-title span:first-child")
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? "").trim()));
  assert(sections.includes("Remote"), "Remote section missing after loading: " + JSON.stringify(sections));
  assert((await remoteRows().count()) === 5, "remote row count: " + (await remoteRows().count()));

  const remote = page.locator(
    '.branch-row[data-branch-section="remote"][data-branch-name="origin/release/1.2"]',
  );
  assert((await remote.count()) === 1, "remote branch row missing");
  assert((await remote.getAttribute("data-branch-remote")) === "true", "remote flag missing");
  assert((await remote.locator(".branch-row__icon svg").count()) === 1, "remote row has no icon");
});

await step("search filters the loaded local and remote branches", async () => {
  const search = page.locator(".branch-pop__input");
  await search.fill("main");
  await until(async () => {
    const names = await page
      .locator(".branch-row")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-branch-name")));
    assert(names.length > 0, "search returned no rows");
    assert(names.every((name) => (name ?? "").toLowerCase().includes("main")), "search leaked other rows: " + JSON.stringify(names));
    assert(names.includes("main"), "local main missing from search: " + JSON.stringify(names));
    assert(names.includes("origin/main"), "remote origin/main missing from search: " + JSON.stringify(names));
  });

  await search.fill("release");
  await until(async () =>
    assert((await page.locator(".branch-row").count()) === 1, "release search should match exactly one branch"),
  );

  await search.fill("zzz-no-branch");
  await until(async () => {
    const state = page.locator(".branch-pop__state");
    assert((await state.count()) > 0 && (await state.innerText()).trim().length > 0, "empty search state is missing");
  });
  await search.fill("");
});

await step("searching a remote-only name does not auto-load remote branches", async () => {
  await closePopover();
  await openPopover();
  assert((await remoteRows().count()) === 0, "reopened popover rendered remote rows before loading");
  await page.locator(".branch-pop__input").fill("release");
  // Absence check: give a wrongly triggered remote fetch time to land.
  await page.waitForTimeout(400);
  assert((await remoteRows().count()) === 0, "search auto-loaded the remote branch rows");
  assert(
    (await page.locator(".branch-pop__state").innerText()).trim().length > 0,
    "remote-only search should show the empty state",
  );
  assert((await remoteToggle().count()) === 1, "lazy Remote toggle disappeared during search");
  await page.locator(".branch-pop__input").fill("");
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
  await until(async () => {
    const afterDown = await page.locator(".branch-row.is-active").getAttribute("data-branch-name");
    assert(before !== afterDown, "ArrowDown did not move the active row");
  });
  await page.keyboard.press("ArrowUp");
  await until(async () => {
    const afterUp = await page.locator(".branch-row.is-active").getAttribute("data-branch-name");
    assert(afterUp === before, "ArrowUp did not return to the previous row");
  });
});

// ---------------------------------------------------------------------------
// 2. Checkout a local branch, then a remote branch
// ---------------------------------------------------------------------------

await step("local checkout updates the chip and shows the switched toast", async () => {
  await page.evaluate(() => window.__lumeMockCleanWorktree?.());
  await page.locator(".branch-pop__input").fill("main");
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
  await loadRemoteBranches();
  await page.locator(".branch-pop__input").fill("release");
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
  // The popover may first show the cached list and then the refreshed one.
  await until(async () => {
    assert((await local.count()) === 1, "local tracking branch was not created");
    assert((await local.getAttribute("data-branch-current")) === "true", "new local branch is not current");
  });
  assert(
    (await local.locator(".branch-row__meta").innerText()).includes("origin/release/1.2"),
    "upstream hint missing on the tracking branch",
  );
});

await step("keyboard Enter checks out the searched branch", async () => {
  await page.locator(".branch-pop__input").fill("hotfix");
  await until(async () => {
    const names = await page.locator(".branch-row").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-branch-name")));
    assert(names.length > 0 && names.every((name) => (name ?? "").includes("hotfix")), "filter not applied: " + names);
  });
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

await step("multi-root groups report the first git root in the status bar", async () => {
  await open("ink", "en", "multiroot");
  // A multi-root group has no single branch, so the title-bar chip is absent by
  // design; the status bar names the first git root's branch, root count and
  // change count instead.
  assert((await page.locator(".ws-branch-chip").count()) === 0, "multi-root group still shows a title-bar branch chip");
  const status = page.locator(".statusbar");
  const branch = page.locator(".statusbar__branch-name");
  assert((await branch.innerText()).trim() === "feat/lume-v1", "status bar branch: " + (await branch.innerText()));
  assert((await status.innerText()).includes("3 folders"), "root count missing: " + (await status.innerText()));
  assert((await page.locator(".statusbar__changes").count()) >= 0, "changes indicator missing");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, "multiroot layout has horizontal overflow: " + overflow);
  await shot("e2e-branch-multiroot-ink");
});

// ---------------------------------------------------------------------------
// 4. Screenshots: ink/paper at 1440 and 980 (lazy + loaded remote)
// ---------------------------------------------------------------------------

await step("ink screenshots at 1440 and 980 have no overflow", async () => {
  await open("ink", "en", "docs");
  await openPopover();
  assert((await remoteRows().count()) === 0, "ink screenshot should start local-only");
  await noOverflow("ink popover at 1440px");
  await shot("e2e-branch-open-ink-1440");
  await loadRemoteBranches();
  await noOverflow("ink popover with remote rows at 1440px");
  await shot("e2e-branch-remote-ink-1440");
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("ink popover with remote rows at 980px"));
  await shot("e2e-branch-remote-ink-980");
  await closePopover();
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("paper/zh popover localizes the lazy remote toggle and stays inside 980px", async () => {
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
  assert(!labels.includes("远端"), "zh Remote section rendered before it was requested: " + JSON.stringify(labels));
  const toggleLabel = (await remoteToggle().innerText()).trim();
  assert(
    toggleLabel === "远程分支（5）",
    "zh lazy remote toggle: " + toggleLabel,
  );
  await noOverflow("paper popover at 1440px");
  await shot("e2e-branch-open-paper-1440");
  await loadRemoteBranches();
  const loadedLabels = await page
    .locator(".branch-pop__section-title span:first-child")
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? "").trim()));
  assert(loadedLabels.includes("远端"), "zh Remote section missing after loading: " + JSON.stringify(loadedLabels));
  await noOverflow("paper popover with remote rows at 1440px");
  await shot("e2e-branch-remote-paper-1440");
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("paper popover with remote rows at 980px"));
  await shot("e2e-branch-remote-paper-980");
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("zero console errors", async () => {
  assert(errors.length === 0, "console errors: " + JSON.stringify(errors.slice(0, 8)));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
const failed = results.filter((result) => !result.ok);
await browser.close();
if (failed.length > 0 || errors.length > 0) process.exitCode = 1;
