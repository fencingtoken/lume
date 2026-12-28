// Smoke test plus shell extras (settings focus trap, ignore list, shortcut
// labels, 980px outline, HTML preview, theme and tabs across a reload).
// Suites: smoke, extras. One alone: LUME_E2E_GREP=extras node tests/e2e/e2e.mjs.
import * as harness from "./harness.mjs";

await harness.suite("smoke", async () => {
const { baseUrl, getBrowser, quiet, shot, until, gotoApp } = harness;
const base = baseUrl;
const results = [];
const errors = [];

const browser = await getBrowser();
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

await gotoApp(page, base + "/?scene=docs&theme=ink&lang=zh");
await quiet(page);

await step("markdown renders title, table, katex", async () => {
  await page.locator(".md-content h1").first().waitFor({ timeout: 8000 });
  await page.locator(".md-content table").first().waitFor({ timeout: 4000 });
  await page.locator(".katex").first().waitFor({ timeout: 4000 });
});
await shot(page, { path: ".screenshots/e2e-docs.png" });

await step("mermaid diagram becomes visible", async () => {
  // Diagrams below the fold load Mermaid lazily once they scroll near the
  // viewport, so bring the first one into view before waiting for its SVG.
  const diagram = page.locator(".md-mermaid").first();
  await diagram.scrollIntoViewIfNeeded();
  const svg = diagram.locator("svg").first();
  await svg.waitFor({ timeout: 12000 });
  const box = await svg.boundingBox();
  if (!box || box.width < 100 || box.height < 60) throw new Error("diagram too small: " + JSON.stringify(box));
});

await step("internal markdown link opens second tab", async () => {
  const link = page.locator('.md-content a', { hasText: "架构说明" }).first();
  await link.scrollIntoViewIfNeeded();
  await link.click();
  await page.locator(".tabbar__tab", { hasText: "architecture.md" }).first().waitFor({ timeout: 6000 });
  // The Markdown viewer is loaded on demand, so the new document can appear a
  // tick after its tab; wait for the heading itself, not only the tab.
  await until(async () => {
    const active = await page.locator(".tabbar__tab--active, .tabbar__tab[aria-selected=\"true\"]").first().innerText();
    return /architecture\.md/i.test(active);
  }, { timeout: 8000 });
  await page.locator(".md-content h1").filter({ hasText: "Architecture" }).first().waitFor({ timeout: 8000 });
});
await shot(page, { path: ".screenshots/e2e-internal-link.png" });

await step("image viewer opens for png", async () => {
  const row = page.locator(".explorer-row", { hasText: "lume-cover.png" }).first();
  await row.click();
  await page.locator('img[src*="lume-cover"]').first().waitFor({ timeout: 6000 });
  const box = await page.locator('img[src*="lume-cover"]').first().boundingBox();
  if (!box || box.width < 80) throw new Error("image not laid out");
});
await shot(page, { path: ".screenshots/e2e-image.png" });

await step("language toggles to English", async () => {
  await page.locator(".statusbar__button", { hasText: "中文" }).first().click();
  await page.locator(".statusbar__readonly", { hasText: "Read only" }).first().waitFor({ timeout: 3000 });
});

await step("command palette opens settings and applies Paper theme", async () => {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette__input").waitFor({ timeout: 3000 });
  await page.locator(".palette__input").fill("settings");
  await quiet(page, { idleMs: 100 });
  await page.keyboard.press("Enter");
  await page.locator(".lm-modal").waitFor({ timeout: 3000 });
  await shot(page, { path: ".screenshots/e2e-settings.png" });
  await page.locator('.theme-card[data-theme="paper"]').click();
  await until(async () => {
    const theme = await page.evaluate(() => document.documentElement.dataset.theme);
    if (theme !== "paper") throw new Error("theme=" + theme);
  });
  await page.keyboard.press("Escape");
  await page.locator(".lm-modal").waitFor({ state: "detached", timeout: 3000 }).catch(() => {});
});
await shot(page, { path: ".screenshots/e2e-paper-theme.png" });

await step("quick open jumps to code file", async () => {
  await page.keyboard.press("ControlOrMeta+p");
  const input = page.locator(".quickopen input").first();
  await input.waitFor({ timeout: 4000 });
  await input.fill("main");
  await page.locator(".quickopen", { hasText: "main.rs" }).first().waitFor({ timeout: 4000 });
  await quiet(page, { idleMs: 100 });
  await page.keyboard.press("Enter");
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "main.rs" }).first().waitFor({ timeout: 5000 });
  await page.locator(".cm-editor").first().waitFor({ timeout: 6000 });
});
await shot(page, { path: ".screenshots/e2e-quickopen.png" });

await step("quick open finds common repeated-letter names", async () => {
  for (const [query, expected] of [
    ["readme", "README.md"],
    ["agent-demo", "agent-demo.mp4"],
  ]) {
    await page.keyboard.press("ControlOrMeta+p");
    const input = page.locator(".quickopen input").first();
    await input.waitFor({ timeout: 4000 });
    await input.fill(query);
    await until(async () => {
      const text = await page.locator(".quickopen").innerText();
      if (!text.includes(expected)) {
        throw new Error(`quick open "${query}" did not find ${expected}: ${text.slice(0, 160)}`);
      }
    });
    await page.keyboard.press("Escape");
    await page.locator(".quickopen").waitFor({ state: "detached", timeout: 3000 }).catch(() => {});
  }
});

await step("full text search returns grouped hits", async () => {
  await page.keyboard.press("ControlOrMeta+Shift+f");
  await page.locator(".search-input").waitFor({ timeout: 4000 });
  await page.locator(".search-input input").fill("Lume");
  await page.locator(".search-results").waitFor({ timeout: 8000 });
  await until(async () => {
    const count = await page.locator(".search-hit").count();
    if (count === 0) throw new Error("no hits rendered");
  });
  await quiet(page, { idleMs: 150 });
});
await shot(page, { path: ".screenshots/e2e-search.png" });

await step("git changes list opens a diff tab", async () => {
  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".palette__input").fill("changes");
  await quiet(page, { idleMs: 100 });
  await page.keyboard.press("Enter");
  await page.locator(".git-group").first().waitFor({ timeout: 5000 });
  const row = page.locator(".git-row", { hasText: "README.md" }).first();
  await row.click();
  await page.locator(".diff-root").first().waitFor({ timeout: 6000 });
  const name = await page.locator(".diff-head__name").first().innerText();
  if (!/README/.test(name)) throw new Error("diff file=" + name);
  await page.locator(".cm-mergeView, .cm-merge").first().waitFor({ timeout: 8000 });
});
await shot(page, { path: ".screenshots/e2e-diff.png" });

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

await harness.suite("extras", async () => {
const { baseUrl, getBrowser, quiet, shot, until, gotoApp, appStore } = harness;
const base = baseUrl;
const results = [];
const errors = [];
const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log("PASS " + name); }
  catch (e) { results.push({ name, ok: false, error: String(e).split("\n")[0] }); console.log("FAIL " + name + " :: " + String(e).split("\n")[0]); }
}

await gotoApp(page, base + "/?scene=docs&theme=ink&lang=en");
await quiet(page);

await step("settings dialog receives focus and traps Tab", async () => {
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator(".lm-modal").waitFor({ timeout: 4000 });
  // The dialog moves focus into itself after mounting.
  await until(async () => {
    const inModal = await page.evaluate(() => {
      const modal = document.querySelector(".lm-modal");
      return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
    });
    if (!inModal) throw new Error("focus is outside the dialog");
  });
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Tab");
    const stillInside = await page.evaluate(() => {
      const modal = document.querySelector(".lm-modal");
      return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
    });
    if (!stillInside) throw new Error("Tab escaped the dialog at step " + i);
  }
});

await step("ignore textarea accepts a typed comma-separated list", async () => {
  const textarea = page.locator("#ignore-patterns");
  await textarea.scrollIntoViewIfNeeded();
  await textarea.fill("");
  await textarea.click();
  await page.keyboard.type("alpha, beta,gamma");
  // The textarea commits on a debounce; the point is that the commit must not
  // rewrite what was typed, so wait for the commit itself to reach the store.
  await until(async () => {
    const saved = await appStore(page, "return s.settings.ignorePatterns");
    if (!["alpha", "beta", "gamma"].every((name) => saved.includes(name))) throw new Error("not committed: " + JSON.stringify(saved));
  }, { timeout: 4000 });
  await harness.frames(page, 2);
  const value = await textarea.inputValue();
  if (value !== "alpha, beta,gamma") throw new Error("value=" + JSON.stringify(value));
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator("#ignore-patterns").waitFor({ timeout: 3000 });
  const reopened = await page.locator("#ignore-patterns").inputValue();
  if (!reopened.includes("beta")) throw new Error("draft not committed: " + JSON.stringify(reopened));
  await page.keyboard.press("Escape");
  // The closing dialog stays in the DOM for its exit transition; under load
  // the next step's strict ".lm-modal" lookup would otherwise see both.
  await page.locator(".lm-modal").waitFor({ state: "detached", timeout: 5000 });
});

await step("shortcut labels are platform-correct", async () => {
  await page.keyboard.press("ControlOrMeta+/");
  await page.locator(".lm-modal").waitFor({ timeout: 3000 });
  const text = await page.locator(".shortcuts").innerText();
  if (text.includes("CTRL")) throw new Error("raw CTRL label present");
  if (!text.includes("⌃Tab")) throw new Error("missing ⌃Tab label");
  await page.keyboard.press("Escape");
});

await step("outline is usable at the 980px minimum window", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(() => checkMinWindow());
  await shot(page, { path: ".screenshots/e2e-min-window.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
});

async function checkMinWindow() {
  const state = await page.evaluate(() => {
    const outline = document.querySelector(".app-outline");
    return {
      display: outline ? getComputedStyle(outline).display : "missing",
      width: outline ? outline.getBoundingClientRect().width : 0,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  if (state.display === "none") throw new Error("outline hidden at 980px");
  if (state.overflowX > 2) throw new Error("horizontal overflow " + state.overflowX);
}

await step("sandboxed HTML preview renders its document", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoApp(page, base + "/?scene=html&theme=ink&lang=zh");
  await quiet(page);
  const frame = page.locator("iframe").first();
  await frame.waitFor({ timeout: 5000 });
  const sandbox = await frame.getAttribute("sandbox");
  if (!sandbox || sandbox.includes("allow-same-origin")) throw new Error("unsafe sandbox=" + sandbox);
  const frameHandle = await frame.elementHandle();
  const contentFrame = frameHandle ? await frameHandle.contentFrame() : null;
  if (!contentFrame) throw new Error("iframe has no content frame");
  await contentFrame.locator("h1").waitFor({ timeout: 5000 });
  const title = await contentFrame.locator("h1").innerText();
  if (!/HTML artifacts/i.test(title)) throw new Error("unexpected preview content");
  await shot(page, { path: ".screenshots/e2e-html.png" });
});

await step("the chosen theme and the open tabs survive a reload", async () => {
  // Pick a theme other than the scene's ink, wait for the debounced save,
  // then reload without ?scene so the mock restores the saved state.
  await appStore(page, "s.updateSettings({ theme: 'paper' })");
  await until(
    () =>
      page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem("lume.mock.state.v1") ?? "null");
        if (saved?.settings?.theme !== "paper") throw new Error("theme not saved yet");
      }),
    { timeout: 4000 },
  );
  const before = await page.locator(".tabbar__tab").evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute("data-tab-id")));
  if (before.length === 0) throw new Error("no tabs open before the reload");
  await gotoApp(page, base + "/");
  await quiet(page);
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "paper") throw new Error("theme after reload=" + theme);
  const after = await page.locator(".tabbar__tab").evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute("data-tab-id")));
  if (after.join("|") !== before.join("|")) throw new Error("tabs before " + JSON.stringify(before) + " after " + JSON.stringify(after));
  await shot(page, { path: ".screenshots/e2e-restored.png" });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) harness.markFailed();
});

harness.finish();
