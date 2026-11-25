import { baseUrl, getBrowser, quiet, shot, until } from "./harness.mjs";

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

await page.goto(base + "/?scene=docs&theme=ink&lang=zh", { waitUntil: "networkidle" });
await quiet(page);

await step("markdown renders title, table, katex", async () => {
  await page.locator(".md-content h1").first().waitFor({ timeout: 8000 });
  await page.locator(".md-content table").first().waitFor({ timeout: 4000 });
  await page.locator(".katex").first().waitFor({ timeout: 4000 });
});
await shot(page, { path: ".screenshots/e2e-docs.png" });

await step("mermaid diagram becomes visible", async () => {
  const svg = page.locator(".md-mermaid svg").first();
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
  await page.keyboard.press("Meta+k");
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
  await page.keyboard.press("Meta+p");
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
    await page.keyboard.press("Meta+p");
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
  await page.keyboard.press("Meta+Shift+f");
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
  await page.keyboard.press("Meta+k");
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
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
