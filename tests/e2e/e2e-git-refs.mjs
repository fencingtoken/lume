import { animationsDone, baseUrl, frames, getBrowser, quiet, shot as takeShot, until } from "./harness.mjs";

/**
 * Git history decorations e2e (task-32).
 *
 * Covers:
 *  - history rows render HEAD/local-branch, remote-branch, tag and local-only chips
 *  - HEAD marker is only on the branch that points at history[0]
 *  - the refs row sits between the summary and the author/time/hash metadata and
 *    truncates with ellipsis instead of colliding with it
 *  - rows stay clickable and the commit detail header shows the same refs
 *  - mock commit flow: after committing, the new HEAD row shows the local badge
 *    and the branch chip without reopening the app
 *  - ink + paper/zh at 1440 and 980, no horizontal overflow, zero console errors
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

async function open(theme, lang) {
  await page.goto(base + "/?scene=diff&theme=" + theme + "&lang=" + lang, {
    waitUntil: "networkidle",
  });
  await quiet(page);
}

async function shot(name) {
  await takeShot(page, { path: ".screenshots/" + name + ".png" });
}

async function openHistory() {
  await page.locator(".git-tabs .lm-segmented__item").nth(1).click();
  await page.locator(".git-commit").first().waitFor({ timeout: 9000 });
  await quiet(page, { idleMs: 150 });
}

async function noOverflow(label) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert(overflow <= 2, label + " has horizontal overflow: " + overflow);
  const clipped = await page.locator(".git-commit__refs").evaluateAll((rows) =>
    rows
      .map((row) => row.scrollWidth - row.clientWidth)
      .filter((delta) => delta > 2),
  );
  assert(clipped.length === 0, label + " clips ref rows: " + JSON.stringify(clipped));
}

const firstRow = () => page.locator(".git-commits .git-commit").first();

async function rowAction(sectionId, rel, action) {
  const row = page.locator('.git-section[data-section="' + sectionId + '"] [data-rel-path="' + rel + '"]');
  await row.first().waitFor({ state: "visible", timeout: 9000 });
  await row.first().hover();
  await animationsDone(page);
  const button = row.first().locator('[data-action="' + action + '"]');
  await button.waitFor({ state: "visible", timeout: 4000 });
  await button.click();
}

// ---------------------------------------------------------------------------
// 1. Ink / English: seeded decorations and layout
// ---------------------------------------------------------------------------

await open("ink", "en");
await openHistory();

await step("history shows branch, remote, tag and local-only decorations", async () => {
  const rows = page.locator(".git-commits .git-commit");
  assert((await rows.count()) >= 4, "expected the seeded commits, got " + (await rows.count()));

  const headBranch = firstRow().locator('[data-ref-kind="branch"]');
  assert((await headBranch.count()) === 1, "HEAD commit should have one local branch chip");
  assert(
    (await headBranch.getAttribute("data-ref-name")) === "feat/lume-v1",
    "branch chip name: " + (await headBranch.getAttribute("data-ref-name")),
  );
  assert(
    (await headBranch.getAttribute("class")).includes("git-ref--branch"),
    "branch chip lost its branch styling",
  );
  assert(
    (await headBranch.locator(".git-ref__head").innerText()).trim() === "HEAD",
    "HEAD marker missing from the branch chip",
  );
  assert((await headBranch.locator("svg").count()) === 1, "branch chip has no icon");

  const local = firstRow().locator("[data-ref-local]");
  assert((await local.count()) === 1, "HEAD commit should carry the Local badge");
  assert((await local.innerText()).trim() === "Local", "Local badge text: " + (await local.innerText()));
  assert(
    (await local.getAttribute("data-tip")) === "Not pushed to the remote yet",
    "Local badge tooltip: " + (await local.getAttribute("data-tip")),
  );
  assert((await local.locator("svg").count()) === 1, "Local badge has no icon");
  assert(
    (await page.locator(".git-commits [data-ref-local]").count()) === 2,
    "two seeded commits are ahead of the mock upstream",
  );

  const remote = page.locator('.git-commits [data-ref-kind="remote"]').first();
  await remote.waitFor({ state: "visible", timeout: 5000 });
  assert(
    (await remote.getAttribute("data-ref-name")) === "origin/feat/lume-v1",
    "remote chip name: " + (await remote.getAttribute("data-ref-name")),
  );
  assert((await remote.locator("svg").count()) === 1, "remote chip has no icon");
  assert(
    (await firstRow().locator('[data-ref-kind="remote"]').count()) === 0,
    "an unpushed HEAD commit must not carry a remote chip",
  );

  const tags = page.locator('.git-commits [data-ref-kind="tag"]');
  const tagNames = await tags.evaluateAll((chips) =>
    chips.map((chip) => chip.getAttribute("data-ref-name")),
  );
  assert(tagNames.includes("v1.2.0"), "tag chips: " + JSON.stringify(tagNames));
  assert(tagNames.includes("v1.0.0"), "tag chips: " + JSON.stringify(tagNames));
  assert((await tags.first().locator("svg").count()) === 1, "tag chip has no icon");
});

await step("ref chips truncate and never collide with author, time or hash", async () => {
  const metrics = await firstRow().evaluate((row) => {
    const box = (selector) => {
      const target = row.querySelector(selector);
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width };
    };
    return {
      summary: box(".git-commit__summary"),
      refs: box(".git-commit__refs"),
      meta: box(".git-commit__meta"),
      author: box(".git-commit__author"),
      hash: box(".git-commit__hash"),
      row: { left: row.getBoundingClientRect().left, right: row.getBoundingClientRect().right },
    };
  });
  assert(metrics.refs, "HEAD row has no refs row");
  assert(metrics.refs.top >= metrics.summary.bottom - 1, "refs overlap the summary");
  assert(metrics.meta.top >= metrics.refs.bottom - 1, "refs overlap the author/time/hash meta");
  assert(metrics.author && metrics.hash, "author or short hash disappeared");
  assert(metrics.author.right <= metrics.meta.right + 0.5, "author overflows the meta row");
  assert(metrics.refs.right <= metrics.row.right + 0.5, "refs overflow the commit row");

  const nameStyle = await page
    .locator(".git-ref__name")
    .first()
    .evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        overflow: style.overflow,
        textOverflow: style.textOverflow,
        whiteSpace: style.whiteSpace,
      };
    });
  assert(nameStyle.overflow === "hidden", "ref name overflow: " + nameStyle.overflow);
  assert(nameStyle.textOverflow === "ellipsis", "ref name text-overflow: " + nameStyle.textOverflow);
  assert(nameStyle.whiteSpace === "nowrap", "ref name wraps: " + nameStyle.whiteSpace);
  const chipMax = await page
    .locator(".git-ref")
    .first()
    .evaluate((element) => getComputedStyle(element).maxWidth);
  assert(chipMax === "128px", "ref chip max-width: " + chipMax);
});

await step("history screenshots at 1440 and 980 in ink", async () => {
  await noOverflow("ink history at 1440px");
  await shot("e2e-git-refs-history-ink-1440");
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("ink history at 980px"));
  await shot("e2e-git-refs-history-ink-980");
  await page.setViewportSize({ width: 1440, height: 900 });
  await frames(page);
});

await step("history rows stay clickable and the commit detail repeats the refs", async () => {
  const summary = (await firstRow().locator(".git-commit__summary").innerText()).trim();
  await firstRow().click();
  await page.locator(".commit-root").waitFor({ state: "visible", timeout: 9000 });
  assert(
    (await page.locator(".commit-head__summary").innerText()).trim() === summary,
    "clicking a history row did not open its commit",
  );
  const headRefs = page.locator(".commit-head__refs");
  assert((await headRefs.count()) === 1, "commit detail header has no refs");
  assert(
    (await headRefs.locator('[data-ref-kind="branch"]').count()) === 1,
    "commit detail is missing its branch chip",
  );
  assert(
    (await headRefs.locator("[data-ref-local]").count()) === 1,
    "commit detail is missing the Local badge",
  );
  await shot("e2e-git-refs-detail-ink");
});

// ---------------------------------------------------------------------------
// 2. Mock commit flow: the new HEAD is local-only and marked
// ---------------------------------------------------------------------------

await step("a new local commit appears in history with branch + Local chips", async () => {
  await page.locator(".git-tabs .lm-segmented__item").first().click();
  await quiet(page, { idleMs: 150 });
  await rowAction("changes", "README.md", "stage");
  await expandCommitBox();
  await page.locator(".git-commit-box__input").fill("test: refs e2e");
  await frames(page);
  await page.locator('[data-action="commit"]').click();
  await page
    .locator('.git-section[data-section="staged"]')
    .waitFor({ state: "detached", timeout: 12000 });

  await page.locator(".git-tabs .lm-segmented__item").nth(1).click();
  await page.waitForFunction(
    () => document.querySelector(".git-commit__summary")?.textContent?.trim() === "test: refs e2e",
    null,
    { timeout: 12000 },
  );
  const first = firstRow();
  assert(
    (await first.locator(".git-commit__summary").innerText()).trim() === "test: refs e2e",
    "new commit is not first in history",
  );
  assert((await first.locator("[data-ref-local]").count()) === 1, "new commit has no Local badge");
  const branch = first.locator('[data-ref-kind="branch"]');
  assert((await branch.count()) === 1, "new commit has no branch chip");
  assert(
    (await branch.getAttribute("data-ref-name")) === "feat/lume-v1",
    "branch chip name: " + (await branch.getAttribute("data-ref-name")),
  );
  assert(
    (await branch.locator(".git-ref__head").innerText()).trim() === "HEAD",
    "branch chip lost the HEAD marker after commit",
  );
  assert(
    (await first.locator('[data-ref-kind="remote"]').count()) === 0,
    "new local commit should not carry a remote chip",
  );
  // The local branch moved to the new HEAD; the old commit keeps its tags but
  // must not keep a second branch chip.
  const branchChips = await page.locator('.git-commits [data-ref-kind="branch"]').count();
  assert(
    branchChips === 1,
    "the local branch chip should only decorate the new HEAD, saw " + branchChips,
  );
  await shot("e2e-git-refs-after-commit-ink");
});

await step("no horizontal overflow after the commit at 980px", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("ink history after commit at 980px"));
  await shot("e2e-git-refs-after-commit-ink-980");
  await page.setViewportSize({ width: 1440, height: 900 });
});

// ---------------------------------------------------------------------------
// 3. Paper / Chinese: localized chips + 980px layout
// ---------------------------------------------------------------------------

await open("paper", "zh");
await openHistory();

await step("paper/zh history localizes refs and the local-only hint", async () => {
  const branch = firstRow().locator('[data-ref-kind="branch"]');
  assert((await branch.count()) === 1, "zh history is missing the branch chip");
  assert(
    (await branch.getAttribute("title")) === "HEAD · feat/lume-v1",
    "zh HEAD branch tooltip: " + (await branch.getAttribute("title")),
  );
  const local = firstRow().locator("[data-ref-local]");
  assert((await local.innerText()).trim() === "本地", "zh Local badge: " + (await local.innerText()));
  assert(
    (await local.getAttribute("data-tip")) === "尚未推送到远端",
    "zh Local tooltip: " + (await local.getAttribute("data-tip")),
  );
  const remote = page.locator('.git-commits [data-ref-kind="remote"]').first();
  assert(
    (await remote.getAttribute("title")) === "远端分支 · origin/feat/lume-v1",
    "zh remote tooltip: " + (await remote.getAttribute("title")),
  );
  const tag = page.locator('.git-commits [data-ref-kind="tag"]').first();
  assert(
    (await tag.getAttribute("title")) === "标签 · v1.2.0",
    "zh tag tooltip: " + (await tag.getAttribute("title")),
  );
  await noOverflow("paper history at 1440px");
  await shot("e2e-git-refs-history-paper-1440");
});

await step("paper history at 980px has no overflow and keeps chips readable", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => noOverflow("paper history at 980px"));
  await animationsDone(page);
  const chip = firstRow().locator(".git-ref").first();
  const metrics = await chip.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height, text: element.textContent ?? "" };
  });
  assert(metrics.width >= 28 && metrics.height >= 15, "chip collapsed at 980px: " + JSON.stringify(metrics));
  assert(metrics.text.includes("HEAD"), "HEAD marker disappeared at 980px: " + metrics.text);
  await shot("e2e-git-refs-history-paper-980");
});

await step("zero console errors", async () => {
  assert(errors.length === 0, "console errors: " + JSON.stringify(errors.slice(0, 8)));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
const failed = results.filter((result) => !result.ok);
await browser.close();
if (failed.length > 0 || errors.length > 0) process.exitCode = 1;
