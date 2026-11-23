import { chromium } from "playwright";
import process from "node:process";

const args = process.argv.slice(2);
const get = (name, fallback) => {
  const index = args.indexOf("--" + name);
  return index >= 0 ? args[index + 1] : fallback;
};
const scene = get("scene", "docs");
const theme = get("theme", "ink");
const lang = get("lang", "zh");
const out = get("out", ".screenshots/dev-shot.png");
const keys = get("keys", "");
const wheel = Number(get("wheel", "0"));
const wait = Number(get("wait", "1500"));
const width = Number(get("width", "1440"));
const height = Number(get("height", "900"));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
await page.goto("http://127.0.0.1:5183/?scene=" + scene + "&theme=" + theme + "&lang=" + lang, { waitUntil: "networkidle" });
await page.waitForTimeout(wait);
if (wheel) {
  await page.mouse.move(width / 2, height / 2);
  await page.mouse.wheel(0, wheel);
  await page.waitForTimeout(900);
}
if (keys) {
  for (const combo of keys.split(",")) {
    const [key, modifier] = combo.split(":");
    await page.keyboard.press(modifier ? key + "+" + modifier : key);
    await page.waitForTimeout(700);
  }
}
await page.screenshot({ path: out });
console.log(JSON.stringify({ out, errors: errors.slice(0, 10) }, null, 2));
await browser.close();
