import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
await page.goto("http://127.0.0.1:5183/?scene=code&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1000);
await page.keyboard.press("Meta+p");
const input = page.locator(".quickopen input").first();
await input.waitFor({ timeout: 4000 });
await input.fill("Button.tsx");
await page.waitForTimeout(300);
await page.keyboard.press("Enter");
await page.waitForTimeout(1200);
const info = await page.evaluate(() => ({
  selectionMatches: document.querySelectorAll(".cm-selectionMatch").length,
  importBg: Array.from(document.querySelectorAll(".cm-content span"))
    .filter((n) => n.textContent === "import")
    .map((n) => getComputedStyle(n).backgroundColor),
  cursorWord: document.querySelector(".cm-line")?.textContent?.slice(0, 20) ?? null,
}));
await page.screenshot({ path: ".screenshots/word-highlight-fixed.png" });
console.log(JSON.stringify(info));
await browser.close();
