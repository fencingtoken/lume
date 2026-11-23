import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const row = page.locator(".explorer-row", { hasText: /^src$/ }).first();
if ((await row.getAttribute("aria-expanded")) === "true") { await row.click(); await page.waitForTimeout(500); }
const out = [];
for (const wait of [300, 800, 1500]) {
  await row.click();
  await page.waitForTimeout(wait);
  out.push({ step: "expand", wait, expanded: await row.getAttribute("aria-expanded") });
  await row.click();
  await page.waitForTimeout(wait);
  out.push({ step: "collapse", wait, expanded: await row.getAttribute("aria-expanded") });
}
console.log(JSON.stringify({ out, errors }));
await browser.close();
