import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const data = await page.evaluate(() => {
  const rows = Array.from(document.querySelectorAll(".explorer-row")).slice(0, 20);
  return rows.map((row) => {
    const chevron = row.querySelector(".explorer-row__chevron");
    const guides = Array.from(row.querySelectorAll(".explorer-guide")).map((g) => {
      const r = g.getBoundingClientRect();
      const before = getComputedStyle(g, "::before");
      return { left: r.left, width: r.width, lineLeft: r.left + parseFloat(before.left || "0") };
    });
    const cr = chevron?.getBoundingClientRect();
    return {
      name: row.querySelector(".explorer-name")?.textContent,
      pad: getComputedStyle(row).paddingLeft,
      chevronCenter: cr ? cr.left + cr.width / 2 : null,
      guides,
    };
  });
});
console.log(JSON.stringify(data, null, 2));
await browser.close();
