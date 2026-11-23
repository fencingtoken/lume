import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const buttons = page.locator(".activity-rail .lm-icon-btn");
const search = buttons.nth(2);
const git = buttons.nth(1);
const results = [];
for (let i = 0; i < 5; i += 1) {
  await search.click();
  await page.waitForTimeout(100);
  const start = performance.now();
  await git.click();
  await page.waitForFunction(() => document.querySelector('.sidebar-pane:not([hidden]) .git-panel, .sidebar-pane:not([hidden]) [class*="git-tabs"]'), { timeout: 3000 }).catch(() => null);
  results.push(Math.round(performance.now() - start));
}
console.log(JSON.stringify({ results }));
await browser.close();
