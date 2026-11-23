import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const row = page.locator(".explorer-row", { hasText: /^src$/ }).first();
// Ensure collapsed.
if ((await row.getAttribute("aria-expanded")) === "true") { await row.click(); await page.waitForTimeout(500); }
const before = await row.getAttribute("aria-expanded");
await row.dblclick();
await page.waitForTimeout(600);
const after = await row.getAttribute("aria-expanded");
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
console.log(JSON.stringify({ before, after, errors }));
await browser.close();
