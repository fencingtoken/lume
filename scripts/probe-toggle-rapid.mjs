import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const row = page.locator(".explorer-row", { hasText: /^src$/ }).first();
if ((await row.getAttribute("aria-expanded")) === "true") { await row.click(); await page.waitForTimeout(600); }
const out = [];
for (const wait of [60, 100, 150, 200, 250]) {
  await row.click();
  await page.waitForTimeout(wait);
  await row.click();
  await page.waitForTimeout(500);
  out.push({ wait, expanded: await row.getAttribute("aria-expanded") });
  if ((await row.getAttribute("aria-expanded")) === "true") { await row.click(); await page.waitForTimeout(500); }
}
console.log(JSON.stringify({ out, errors }));
await browser.close();
