import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(2500);
const data = await page.evaluate(() => {
  const node = document.querySelector(".md-mermaid");
  if (!node) return { error: "no mermaid" };
  const body = node.querySelector(".md-mermaid__body");
  const wrap = node.querySelector(".md-mermaid__svg");
  const svg = node.querySelector("svg");
  const r = (el) => el ? { w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) } : null;
  const cs = svg ? getComputedStyle(svg) : null;
  return {
    node: r(node), body: r(body), wrap: r(wrap), svg: r(svg),
    attrs: svg ? { width: svg.getAttribute("width"), height: svg.getAttribute("height"), viewBox: svg.getAttribute("viewBox"), style: svg.getAttribute("style") } : null,
    computed: cs ? { width: cs.width, height: cs.height, maxWidth: cs.maxWidth } : null,
  };
});
console.log(JSON.stringify(data, null, 2));
await browser.close();
