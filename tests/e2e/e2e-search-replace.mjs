// Workspace search & replace (task-42) — browser mock coverage.
//
// Covers: the folded replace row (toggle, ⌘⌥F, Esc folds back, one match
// count), replace input + disabled states, Replace current (one exact
// match), Replace All (every occurrence on matched lines), regex capture-group
// expansion, case-sensitive and whole-word options, dirty-tab confirmation and
// skip, mtime CONFLICT abort, no-results state, fixture restore, 980 px linen
// layout and console/page errors.
//
// Run with the shared dev server: node tests/e2e/e2e-search-replace.mjs
import { baseUrl, frames, getBrowser, quiet, shot, until, gotoApp, reloadApp } from "./harness.mjs";

const base = baseUrl;
const ATLAS = "/Users/demo/atlas";
const COMPARE = ATLAS + "/examples/compare-left.txt";
const MAIN = ATLAS + "/src/main.rs";
const results = [];
const errors = [];

const browser = await getBrowser();
let context = null;
let page = null;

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

async function open(path, viewport) {
  if (context) await context.close();
  context = await browser.newContext({
    viewport: viewport ?? { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push("pageerror: " + error));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push("console: " + message.text());
  });
  await gotoApp(page, base + path);
  await quiet(page);
}

async function setQuery(value) {
  const input = page.locator(".search-input input");
  await input.waitFor({ timeout: 8000 });
  await input.fill(value);
  await settleSearch();
}

// SearchPanel marks .search-body aria-busy from the moment a query changes
// (through its 220 ms debounce) until the scan's result is committed. A few
// frames let the change reach that flag, then the flag says when it is done.
async function settleSearch() {
  await frames(page, 3);
  await page.waitForFunction(() => document.querySelector(".search-body")?.getAttribute("aria-busy") !== "true", null, {
    timeout: 9000,
  });
  await frames(page);
}

async function setInclude(value) {
  if ((await page.locator(".search-include input").count()) === 0) {
    await page.locator(".search-include-toggle").click();
    await page.locator(".search-include input").first().waitFor({ timeout: 5000 });
  }
  const input = page.locator(".search-include input").first();
  await input.fill(value);
  await settleSearch();
}

async function waitHits(expected) {
  await page.locator(".search-hit").first().waitFor({ timeout: 9000 });
  const count = await page.locator(".search-hit").count();
  if (count !== expected) throw new Error("expected " + expected + " hits, got " + count);
}

async function savedContent(path) {
  return page.evaluate((target) => {
    const raw = sessionStorage.getItem("lume.mock.edits.v1");
    if (!raw) return null;
    return JSON.parse(raw)[target]?.content ?? null;
  }, path);
}

// The replace row is folded by default; the toggle unfolds it.
async function openReplace() {
  if ((await page.locator(".search-replace").count()) === 0) {
    await page.locator(".search-replace-toggle").click();
  }
  await page.locator(".search-replace-input input").waitFor({ timeout: 5000 });
}

async function replaceWith(value) {
  await openReplace();
  const input = page.locator(".search-replace-input input");
  await input.fill(value);
  await frames(page);
}

async function toastText() {
  const toast = page.locator(".search-toast");
  await toast.waitFor({ timeout: 6000 });
  return toast.innerText();
}

async function dismissToast() {
  const close = page.locator(".search-toast .lm-icon-btn");
  if ((await close.count()) > 0) {
    await close.first().click();
    await page.locator(".search-toast").waitFor({ state: "detached", timeout: 3000 }).catch(() => {});
  }
}

async function replaceCurrent() {
  await page.locator(".search-replace-current").click();
}

// Replace All always opens the confirmation dialog (VS Code semantics), even
// when no tab has unsaved edits; the dialog lists the dirty files that will be
// skipped. Callers either confirm right away or assert on the dialog first.
async function replaceAll() {
  await page.locator(".search-replace-all").click();
}

async function confirmReplaceAll() {
  const dialog = page.locator(".search-confirm");
  await dialog.waitFor({ timeout: 6000 });
  await dialog.locator(".lm-btn--primary").click();
  await dialog.waitFor({ state: "detached", timeout: 6000 });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ------------------------------------------------------------------ */
/* 1. Literal replace current touches exactly one match               */
/* ------------------------------------------------------------------ */
await step("replace row starts folded and opens from the toggle or ⌘⌥F", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("reading");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
  assert((await page.locator(".search-replace").count()) === 0, "replace row is open before it was asked for");
  assert(
    (await page.locator(".search-replace-toggle").getAttribute("aria-expanded")) === "false",
    "toggle does not report the folded row",
  );
  // ⌘↵ in the search field must not replace anything while the row is folded.
  await page.locator(".search-input input").press("Meta+Enter");
  assert((await page.locator(".search-confirm").count()) === 0, "⌘↵ started Replace All with the row folded");
  await page.locator(".search-input input").press("Meta+Alt+KeyF");
  await page.locator(".search-replace-input input").waitFor();
  await until(async () =>
    assert(
      await page.locator(".search-replace-input input").evaluate((element) => element === document.activeElement),
      "⌘⌥F did not focus the replace field",
    ),
  );
  // Esc on the empty field folds the row and returns to the query.
  await page.keyboard.press("Escape");
  await page.locator(".search-replace").waitFor({ state: "detached" });
  await page.locator(".search-replace-toggle").click();
  await page.locator(".search-replace-input input").waitFor();
  // One count only: the summary row; the replace row adds none.
  const summary = await page.locator(".search-summary-count").innerText();
  assert(summary.includes("3 results"), "summary count missing: " + summary);
  const slot = await page.locator("[data-testid=search-replace-count]").innerText();
  assert(slot.trim() === "", "replace row repeats the count: " + slot);
});

await step("replace current swaps one match and refreshes results", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("reading");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
  await replaceWith("browsing");
  await shot(page, { path: ".screenshots/search-replace-ink.png" });
  await replaceCurrent();
  const text = await toastText();
  assert(text.includes("Replaced 1"), "unexpected toast: " + text);
  const saved = await savedContent(COMPARE);
  assert(saved !== null, "file was not written");
  assert(
    saved.includes("Lume keeps the browsing surface deliberately small."),
    "active hit was not replaced",
  );
  assert((saved.match(/browsing/g) || []).length === 1, "more than one occurrence was replaced");
  await settleSearch();
  // Only the active hit was replaced: the two other lines still match.
  await until(async () => assert((await page.locator(".search-hit").count()) === 2, "results did not refresh after replace"));
  assert(
    !(await page.locator(".search-replace-current").isDisabled()),
    "Replace button disabled while results remain",
  );
});

/* ------------------------------------------------------------------ */
/* 2. Replace only one of several matches on the same line            */
/* ------------------------------------------------------------------ */
await step("replace current does not replace other matches on the line", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("e");
  await setInclude("examples/compare-left.txt");
  await page.locator(".search-hit").first().waitFor({ timeout: 9000 });
  assert((await page.locator(".search-hit").count()) > 3, "expected several lines with the letter e");
  await replaceWith("E");
  await replaceCurrent();
  const text = await toastText();
  assert(text.includes("Replaced 1"), "unexpected toast: " + text);
  const saved = await savedContent(COMPARE);
  assert(saved.startsWith("# RElease notes — compare fixture"), "first match not replaced: " + saved.split("\n")[0]);
});

/* ------------------------------------------------------------------ */
/* 3. Replace All replaces every occurrence on the matched lines      */
/* ------------------------------------------------------------------ */
await step("replace all rewrites every occurrence and restores cleanly", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("reading");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
  await replaceWith("browsing");
  await replaceAll();
  await confirmReplaceAll();
  const text = await toastText();
  assert(text.includes("Replaced 3"), "unexpected toast: " + text);
  const saved = await savedContent(COMPARE);
  assert(saved !== null, "file was not written");
  assert((saved.match(/browsing/g) || []).length === 3, "not every occurrence was replaced");
  assert(!/reading/i.test(saved), "remaining occurrences after Replace All");
  await until(async () => {
    assert((await page.locator(".search-hit").count()) === 0, "results did not refresh");
  });

  // The fixture is restored by the mock reset seam; the page re-reads it.
  await page.evaluate(() => window.__lumeMockResetEdits?.());
  await reloadApp(page);
  await quiet(page);
  await setQuery("reading");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
});

/* ------------------------------------------------------------------ */
/* 4. Regex capture-group expansion                                   */
/* ------------------------------------------------------------------ */
await step("regex replacement expands $1 and $2 groups", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("(Lume) (keeps)");
  await page.locator('.search-toolbar [aria-label="Regex"]').click();
  await settleSearch();
  await setInclude("examples/compare-left.txt");
  await waitHits(1);
  await replaceWith("$2 $1");
  await replaceCurrent();
  const text = await toastText();
  assert(text.includes("Replaced 1"), "unexpected toast: " + text);
  const saved = await savedContent(COMPARE);
  assert(
    saved.includes("keeps Lume the reading surface"),
    "capture groups did not expand: " + saved.split("\n")[0],
  );
});

/* ------------------------------------------------------------------ */
/* 5. Case-sensitive and whole-word aware replacement                */
/* ------------------------------------------------------------------ */
await step("case-sensitive replace leaves other casings untouched", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("reading");
  await page.locator('.search-toolbar [aria-label="Case sensitive"]').click();
  await settleSearch();
  await setInclude("examples/compare-left.txt");
  await waitHits(1);
  await replaceWith("READING");
  await replaceCurrent();
  const text = await toastText();
  assert(text.includes("Replaced 1"), "unexpected toast: " + text);
  const saved = await savedContent(COMPARE);
  assert(saved.includes("the READING surface"), "lowercase match not replaced");
  assert(saved.includes("## Reading"), "capitalized heading was changed by a case-sensitive replace");
});

await step("whole-word option narrows results and disables replace", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("readin");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
  await page.locator('.search-toolbar [aria-label="Whole word"]').click();
  await until(async () => {
    assert((await page.locator(".search-hit").count()) === 0, "whole word did not narrow results");
  });
  // The empty state names the cause and offers the way back.
  await page.locator(".lm-empty").getByRole("button", { name: "Reset options" }).waitFor();
  await openReplace();
  assert(
    await page.locator(".search-replace-all").isDisabled(),
    "Replace All stayed enabled with no whole-word results",
  );
});

/* ------------------------------------------------------------------ */
/* 6. Dirty tab: confirm, skip, never overwrite the saved file        */
/* ------------------------------------------------------------------ */
await step("dirty tab is confirmed and skipped by Replace All", async () => {
  await open("/?scene=code&theme=ink&lang=en");
  await page.locator(".cm-content").first().waitFor({ timeout: 15000 });
  await page.locator(".cm-content").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("// e2e-search-replace-dirty");
  await until(async () => {
    assert((await page.locator(".tabbar__dirty").count()) === 1, "editing did not mark the tab dirty");
  });

  await page.keyboard.press("Meta+Shift+F");
  await page.locator(".search-input input").waitFor({ timeout: 6000 });
  await setQuery("fn app_info");
  await setInclude("src/main.rs");
  await waitHits(1);
  await replaceWith("fn describe_app");
  await replaceAll();

  const dialog = page.locator(".search-confirm");
  await dialog.waitFor({ timeout: 6000 });
  const dialogText = await dialog.innerText();
  assert(dialogText.includes("main.rs"), "confirmation does not name the dirty file: " + dialogText);
  await shot(page, { path: ".screenshots/search-replace-dirty-confirm.png" });
  await dialog.locator(".lm-btn--primary").click();
  const text = await toastText();
  assert(/Skipped/i.test(text), "summary does not report the skip: " + text);
  assert((await savedContent(MAIN)) === null, "dirty file was overwritten on disk");
  assert((await page.locator(".tabbar__dirty").count()) === 1, "dirty flag was cleared");

  await dismissToast();
  await replaceCurrent();
  const currentToast = await toastText();
  assert(/unsaved changes/i.test(currentToast), "Replace current did not warn about the dirty tab");
  assert((await savedContent(MAIN)) === null, "Replace current overwrote a dirty file");
});

/* ------------------------------------------------------------------ */
/* 7. Optimistic mtime conflict stops the batch                       */
/* ------------------------------------------------------------------ */
await step("external change between read and write reports CONFLICT", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("Lume");
  await setInclude("examples/compare-left.txt");
  await waitHits(1);
  await replaceWith("Luma");
  await page.evaluate((path) => window.__lumeMockExternalChangeOnNextWrite?.(path), COMPARE);
  await replaceCurrent();
  const text = await toastText();
  assert(/changed on disk/i.test(text), "conflict was not reported: " + text);
  assert((await savedContent(COMPARE)) === null, "conflicting file was overwritten");
  assert((await page.locator(".search-hit").count()) === 1, "results changed despite the conflict");
});

/* ------------------------------------------------------------------ */
/* 8. No results disables both actions                                */
/* ------------------------------------------------------------------ */
await step("no results leaves replace visible but disabled", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("zzzz-no-such-token");
  await page.locator(".lm-empty__title").first().waitFor({ timeout: 6000 });
  const title = await page.locator(".lm-empty__title").first().innerText();
  assert(title.trim() === "No results", "unexpected empty title: " + title);
  await openReplace();
  assert(await page.locator(".search-replace-current").isDisabled(), "Replace enabled with no results");
  assert(await page.locator(".search-replace-all").isDisabled(), "Replace All enabled with no results");
});

/* ------------------------------------------------------------------ */
/* 9. Narrow linen layout (980 px)                                    */
/* ------------------------------------------------------------------ */
await step("replace row fits the narrow linen sidebar", async () => {
  await open("/?scene=search&theme=linen&lang=zh", { width: 980, height: 620 });
  await setQuery("reading");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
  await replaceWith("浏览");
  const overflow = await page.locator(".search-replace").evaluate((element) => element.scrollWidth - element.clientWidth);
  assert(overflow <= 1, "replace row overflows horizontally by " + overflow + "px");
  const count = await page.locator(".search-summary-count").innerText();
  assert(count.includes("3 个结果"), "summary count missing in zh: " + count);
  const all = page.locator(".search-replace-all");
  const box = await all.boundingBox();
  assert(box !== null && box.x + box.width <= 980, "Replace All is clipped at 980px");
  await shot(page, { path: ".screenshots/search-replace-linen-980.png" });
});

/* ------------------------------------------------------------------ */
/* 9b. Recent searches replace the fixed suggestions                   */
/* ------------------------------------------------------------------ */
await step("the empty search offers recent queries, not fixed words, and can clear them", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("");
  await page.locator(".search-intro").waitFor({ timeout: 6000 });
  // A fresh workspace has no history: no suggestion row at all.
  assert((await page.locator(".search-intro .search-suggestion").count()) === 0, "suggestions shown without any history");
  // Typing alone does not record (no prefixes); opening a result does.
  await setQuery("readin");
  await setQuery("reading");
  await page.locator(".search-hit").first().waitFor({ timeout: 9000 });
  await page.locator(".search-hit").first().click();
  await until(async () => {
    const raw = await page.evaluate(() => localStorage.getItem("lume.search.recent.v1"));
    if (!raw || !raw.includes('"reading"')) throw new Error("recent searches=" + raw);
  });
  await setQuery("");
  const chips = page.locator("[data-search-recent] .search-suggestion");
  await chips.first().waitFor({ timeout: 6000 });
  const labels = await chips.allInnerTexts();
  assert(labels.join("|") === "reading", "recent list=" + labels.join("|"));
  await chips.first().click();
  await until(async () => {
    const value = await page.locator(".search-input input").inputValue();
    if (value !== "reading") throw new Error("chip did not fill the query: " + value);
  });
  await setQuery("");
  const clear = page.locator("[data-search-recent-clear]");
  assert((await clear.getAttribute("aria-label")) === "Clear recent searches", "clear button has no label");
  await clear.click();
  await page.locator("[data-search-recent]").waitFor({ state: "detached", timeout: 4000 });
  assert((await page.evaluate(() => localStorage.getItem("lume.search.recent.v1"))) === null, "clear left history behind");
});

/* ------------------------------------------------------------------ */
/* 10. Pristine fixture after the suite                                */
/* ------------------------------------------------------------------ */
await step("fixtures are untouched when the suite finishes", async () => {
  await open("/?scene=search&theme=ink&lang=en");
  await setQuery("reading");
  await setInclude("examples/compare-left.txt");
  await waitHits(3);
  assert((await savedContent(COMPARE)) === null, "mock edits leaked between contexts");
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
if (context) await context.close();
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
