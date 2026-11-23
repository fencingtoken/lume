import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const files = page.locator(".activity-rail .lm-icon-btn").nth(0);
// Toggle closed (if currently open).
await files.click();
await page.waitForTimeout(500);
const data = await page.evaluate(() => {
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { width: r.width, left: r.left, right: r.right, display: cs.display, flex: cs.flex, minWidth: cs.minWidth, padding: cs.padding, border: cs.borderRightWidth, closed: el.getAttribute("data-closed"), hidden: el.hasAttribute("hidden") };
  };
  return { sidebar: box(".app-sidebar"), main: box(".app-main"), rail: box(".activity-rail"), viewer: box(".app-viewer"), resizer: box(".app-resizer") };
});
await page.screenshot({ path: ".screenshots/sidebar-closed-probe.png" });
console.log(JSON.stringify(data, null, 2));
await browser.close();
