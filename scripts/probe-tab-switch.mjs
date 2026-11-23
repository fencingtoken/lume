import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto("http://127.0.0.1:5183/?scene=docs&theme=paper&lang=zh", { waitUntil: "networkidle" });
await page.waitForTimeout(1200);
const tabs = page.locator(".tabbar__tab");
if (await tabs.count() < 2) {
  await page.keyboard.press("Meta+p");
  const input = page.locator(".quickopen input").first();
  await input.waitFor();
  await input.fill("architecture.md");
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(800);
}
const count = await tabs.count();
await tabs.nth(0).click();
await page.waitForTimeout(400);
const before = await page.evaluate(() => {
  const el = document.querySelector(".app-viewer > *");
  const cs = el ? getComputedStyle(el) : null;
  return { animation: cs?.animationName, duration: cs?.animationDuration, opacity: cs?.opacity, transform: cs?.transform };
});
await tabs.nth(1).click();
const samples = [];
for (let i = 0; i < 6; i += 1) {
  samples.push(await page.evaluate(() => {
    const el = document.querySelector(".app-viewer > *");
    const cs = el ? getComputedStyle(el) : null;
    return { t: Math.round(performance.now()), animation: cs?.animationName, opacity: cs?.opacity, transform: cs?.transform, cls: el?.className };
  }));
  await page.waitForTimeout(30);
}
console.log(JSON.stringify({ count, before, samples }, null, 2));
await browser.close();
