import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
await page.goto("http://127.0.0.1:5183/?scene=code&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
async function measure() {
  return page.evaluate(() => {
    const line = document.querySelectorAll(".cm-line")[2];
    const gutter = document.querySelectorAll(".cm-lineNumbers .cm-gutterElement")[3];
    const rectOf = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const r = range.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { top: r.top, bottom: r.bottom, center: r.top + r.height / 2, font: cs.fontSize, lineHeight: cs.lineHeight };
    };
    return { line: line && rectOf(line), gutter: gutter && rectOf(gutter) };
  });
}
const before = await measure();
await page.screenshot({ path: ".screenshots/line-number-probe.png" });
await page.evaluate(() => document.documentElement.style.setProperty("--code-font-size", "18px"));
await page.waitForTimeout(400);
const after = await measure();
await page.screenshot({ path: ".screenshots/line-number-probe-18.png" });
console.log(JSON.stringify({ before, after }, null, 2));
await browser.close();
