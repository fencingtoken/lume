import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const row = page.locator(".explorer-row", { hasText: /^src$/ }).first();
if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
await page.waitForTimeout(400);
const samples = await page.evaluate(() => new Promise((resolve) => {
  const row = Array.from(document.querySelectorAll(".explorer-row")).find((r) => r.textContent === "src");
  const out = [];
  row?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  const start = performance.now();
  const timer = setInterval(() => {
    const rows = Array.from(document.querySelectorAll(".explorer-row"));
    out.push({ t: Math.round(performance.now() - start), count: rows.length, heights: Array.from(new Set(rows.map((r) => Math.round(r.getBoundingClientRect().height)))), collapsing: document.querySelectorAll(".explorer-row.is-collapsing").length });
    if (performance.now() - start > 400) { clearInterval(timer); resolve(out); }
  }, 16);
}));
console.log(JSON.stringify(samples));
await browser.close();
