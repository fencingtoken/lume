import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const logs = [];
page.on("console", (m) => logs.push(m.type() + ": " + m.text()));
page.on("pageerror", (e) => logs.push("pageerror: " + String(e)));
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
await page.keyboard.press("Meta+p");
const input = page.locator(".quickopen input").first();
await input.waitFor();
await input.fill("mermaid-debug");
await page.waitForTimeout(500);
await page.keyboard.press("Enter");
await page.waitForTimeout(3500);
const data = await page.evaluate(() => Array.from(document.querySelectorAll(".md-mermaid")).map((node) => {
  const body = node.querySelector(".md-mermaid__body");
  const svg = node.querySelector("svg");
  const err = node.querySelector(".md-mermaid__error");
  const r = (el) => el ? { w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) } : null;
  return {
    state: node.dataset.state,
    node: r(node), body: r(body), svg: r(svg),
    attrs: svg ? { width: svg.getAttribute("width"), height: svg.getAttribute("height"), viewBox: svg.getAttribute("viewBox"), style: svg.getAttribute("style") } : null,
    error: err?.textContent?.slice(0, 400) ?? null,
    bodyHtml: body?.innerHTML?.slice(0, 400) ?? null,
  };
}));
console.log(JSON.stringify({ data, logs: logs.slice(-12) }, null, 2));
await page.screenshot({ path: ".screenshots/mermaid-debug-real.png" });
await browser.close();
