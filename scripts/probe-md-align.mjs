import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1600);
const data = await page.evaluate(() => {
  const doc = document.querySelector(".md-doc");
  const content = document.querySelector(".md-content");
  const nodes = Array.from(content?.children ?? []).slice(0, 12).map((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { tag: el.tagName, cls: el.className, left: Math.round(r.left), width: Math.round(r.width), maxWidth: cs.maxWidth, marginLeft: cs.marginLeft };
  });
  const dr = doc?.getBoundingClientRect();
  return { doc: dr ? { left: Math.round(dr.left), width: Math.round(dr.width) } : null, measure: doc ? getComputedStyle(doc).getPropertyValue("--md-measure") : null, nodes };
});
console.log(JSON.stringify(data, null, 2));
await browser.close();
