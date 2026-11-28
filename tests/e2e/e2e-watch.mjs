// Live-refresh (task-25) browser coverage.
//
// The desktop app receives debounced native events on `lume://fs-change`. The
// browser mock has no filesystem, so App.tsx listens on the same payload through
// a `lume:fs-change` CustomEvent. That seam is what this suite drives.
import { baseUrl, getBrowser, quiet, shot, until, gotoApp, appStore, readingSaved } from "./harness.mjs";

const base = baseUrl;
const WORKSPACE = "/Users/demo/atlas";
const results = [];
const errors = [];
const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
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

// An external change is a new version on disk plus the watcher batch: an open
// tab compares the disk with what it read and ignores a batch for that version.
async function dispatchChange(paths, kind = "modified") {
  await page.evaluate(
    ({ workspace, paths, kind }) => {
      for (const path of paths) window.__lumeMockTouch?.(workspace + "/" + path);
      window.dispatchEvent(new CustomEvent("lume:fs-change", { detail: { workspace, paths, kind } }));
    },
    { workspace: WORKSPACE, paths, kind },
  );
}

async function markViewer(probe) {
  return page.evaluate((value) => {
    const element = document.querySelector(".md-scroll");
    if (!element) return null;
    element.dataset.watchProbe = value;
    return element.scrollTop;
  }, probe);
}

async function toggleAutoRefresh(expected) {
  await page.keyboard.press("Meta+,");
  await page.locator(".lm-modal").waitFor({ timeout: 4000 });
  const search = page.locator(".settings-search input");
  await search.fill("auto");
  const toggle = page.locator('button[role="switch"][aria-label="Auto-refresh external changes"]');
  await toggle.waitFor({ timeout: 4000 });
  const checked = await toggle.getAttribute("aria-checked");
  if (checked === String(expected)) {
    // Already in the desired state (previous step may have failed); keep going.
  } else {
    await toggle.click();
    await page.waitForFunction(
      (want) => {
        const node = document.querySelector('button[role="switch"][aria-label="Auto-refresh external changes"]');
        return node?.getAttribute("aria-checked") === String(want);
      },
      expected,
      { timeout: 3000 },
    );
  }
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator(".lm-modal").waitFor({ state: "detached", timeout: 3000 });
}

await gotoApp(page, base + "/?scene=docs&theme=ink&lang=en");
await page.locator(".md-scroll").first().waitFor({ timeout: 15000 });
await quiet(page);

await step("settings exposes the auto-refresh switch (default on)", async () => {
  await page.keyboard.press("Meta+,");
  await page.locator(".lm-modal").waitFor({ timeout: 4000 });
  await page.locator(".settings-search input").fill("auto");
  const toggle = page.locator('button[role="switch"][aria-label="Auto-refresh external changes"]');
  await toggle.waitFor({ timeout: 4000 });
  const checked = await toggle.getAttribute("aria-checked");
  if (checked !== "true") throw new Error("autoRefresh default is not on: " + checked);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator(".lm-modal").waitFor({ state: "detached", timeout: 3000 });
});

let expectedScroll = 0;
await step("reading position is seeded before the external change", async () => {
  expectedScroll = await page.evaluate(() => {
    const element = document.querySelector(".md-scroll");
    const max = element.scrollHeight - element.clientHeight;
    const target = Math.min(420, Math.max(0, max));
    element.scrollTop = target;
    element.dispatchEvent(new Event("scroll"));
    return target;
  });
  if (expectedScroll <= 0) throw new Error("document is not scrollable");
  // MarkdownViewer saves the reading position on a 280 ms debounce.
  await readingSaved(page, "/README.md", expectedScroll, { tolerance: 10 });
});

await step("external change shows the 'File updated' notice", async () => {
  await markViewer("before");
  await dispatchChange(["README.md"]);
  const toast = page.locator(".app-toast", { hasText: "File updated" });
  await toast.waitFor({ timeout: 4000 });
});

await step("the open markdown viewer remounts and restores its scroll position", async () => {
  await page.waitForFunction(
    () => {
      const element = document.querySelector(".md-scroll");
      return Boolean(element) && element.dataset.watchProbe !== "before";
    },
    { timeout: 5000 },
  );
  await until(async () => {
    const scrollTop = await page.evaluate(() => document.querySelector(".md-scroll")?.scrollTop ?? 0);
    if (Math.abs(scrollTop - expectedScroll) > 10) {
      throw new Error("scroll lost after remount: " + scrollTop + " vs " + expectedScroll);
    }
  });
  await shot(page, { path: ".screenshots/e2e-watch-toast.png" });
});

await step("the notice auto-dismisses", async () => {
  let count;
  await until(async () => {
    count = await page.locator(".app-toast", { hasText: "File updated" }).count();
    if (count !== 0) throw new Error("toast is still visible");
  });
});

await step("tree expansion is preserved across a silent refresh", async () => {
  const before = await page.locator('.explorer-row[aria-expanded="true"]').count();
  if (before === 0) throw new Error("no expanded folders to begin with");
  await dispatchChange(["docs/architecture.md", "src/main.rs"]);
  // Absence check: give a wrongly triggered tree reload time to happen.
  await page.waitForTimeout(700);
  const after = await page.locator('.explorer-row[aria-expanded="true"]').count();
  if (after !== before) throw new Error("expanded folders changed: " + before + " -> " + after);
});

await step("quick open still indexes the workspace after a change", async () => {
  await page.keyboard.press("Meta+p");
  await page.locator(".quickopen-input").waitFor({ timeout: 4000 });
  await page.locator(".quickopen-input").fill("readme");
  await page.locator(".quickopen-item").first().waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await page.locator(".quickopen").waitFor({ state: "detached", timeout: 3000 });
});

await step("with auto-refresh off the viewer is not remounted", async () => {
  await toggleAutoRefresh(false);
  await markViewer("auto-off");
  await dispatchChange(["README.md"]);
  // Absence check: give a wrongly raised toast time to appear.
  await page.waitForTimeout(900);
  const toast = await page.locator(".app-toast", { hasText: "File updated" }).count();
  if (toast !== 0) throw new Error("toast shown while auto-refresh is off");
  const probe = await page.evaluate(() => document.querySelector(".md-scroll")?.dataset.watchProbe);
  if (probe !== "auto-off") throw new Error("viewer remounted while auto-refresh is off");
  await shot(page, { path: ".screenshots/e2e-watch-off.png" });
});

await step("auto-refresh can be turned back on", async () => {
  await toggleAutoRefresh(true);
  await markViewer("auto-on");
  await dispatchChange(["README.md"]);
  await page.waitForFunction(
    () => {
      const element = document.querySelector(".md-scroll");
      return Boolean(element) && element.dataset.watchProbe !== "auto-on";
    },
    { timeout: 5000 },
  );
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
