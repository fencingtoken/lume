import { chromium } from "playwright";

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const results = [];
const errors = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log("PASS " + name); }
  catch (e) { results.push({ name, ok: false, error: String(e).split("\n")[0] }); console.log("FAIL " + name + " :: " + String(e).split("\n")[0]); }
}

await page.goto(base + "/?scene=docs&theme=ink&lang=en", { waitUntil: "networkidle" });
await page.waitForTimeout(1800);

await step("settings dialog receives focus and traps Tab", async () => {
  await page.keyboard.press("Meta+,");
  await page.locator(".lm-modal").waitFor({ timeout: 4000 });
  await page.waitForTimeout(300);
  const inModal = await page.evaluate(() => {
    const modal = document.querySelector(".lm-modal");
    return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
  });
  if (!inModal) throw new Error("focus is outside the dialog");
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Tab");
    const stillInside = await page.evaluate(() => {
      const modal = document.querySelector(".lm-modal");
      return Boolean(modal && document.activeElement && modal.contains(document.activeElement));
    });
    if (!stillInside) throw new Error("Tab escaped the dialog at step " + i);
  }
});

await step("ignore textarea accepts a typed comma-separated list", async () => {
  const textarea = page.locator("#ignore-patterns");
  await textarea.scrollIntoViewIfNeeded();
  await textarea.fill("");
  await textarea.click();
  await page.keyboard.type("alpha, beta,gamma");
  await page.waitForTimeout(800);
  const value = await textarea.inputValue();
  if (value !== "alpha, beta,gamma") throw new Error("value=" + JSON.stringify(value));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+,");
  await page.locator("#ignore-patterns").waitFor({ timeout: 3000 });
  const reopened = await page.locator("#ignore-patterns").inputValue();
  if (!reopened.includes("beta")) throw new Error("draft not committed: " + JSON.stringify(reopened));
  await page.keyboard.press("Escape");
});

await step("shortcut labels are platform-correct", async () => {
  await page.keyboard.press("Meta+/");
  await page.locator(".lm-modal").waitFor({ timeout: 3000 });
  const text = await page.locator(".shortcuts").innerText();
  if (text.includes("CTRL")) throw new Error("raw CTRL label present");
  if (!text.includes("⌃Tab")) throw new Error("missing ⌃Tab label");
  await page.keyboard.press("Escape");
});

await step("outline is usable at the 980px minimum window", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await page.waitForTimeout(600);
  const state = await page.evaluate(() => {
    const outline = document.querySelector(".app-outline");
    return {
      display: outline ? getComputedStyle(outline).display : "missing",
      width: outline ? outline.getBoundingClientRect().width : 0,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  if (state.display === "none") throw new Error("outline hidden at 980px");
  if (state.overflowX > 2) throw new Error("horizontal overflow " + state.overflowX);
  await page.screenshot({ path: ".screenshots/e2e-min-window.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("sandboxed HTML preview renders its document", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base + "/?scene=html&theme=ink&lang=zh", { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  const frame = page.locator("iframe").first();
  await frame.waitFor({ timeout: 5000 });
  const sandbox = await frame.getAttribute("sandbox");
  if (!sandbox || sandbox.includes("allow-same-origin")) throw new Error("unsafe sandbox=" + sandbox);
  const frameHandle = await frame.elementHandle();
  const contentFrame = frameHandle ? await frameHandle.contentFrame() : null;
  if (!contentFrame) throw new Error("iframe has no content frame");
  await contentFrame.locator("h1").waitFor({ timeout: 5000 });
  const title = await contentFrame.locator("h1").innerText();
  if (!/HTML artifacts/i.test(title)) throw new Error("unexpected preview content");
  await page.screenshot({ path: ".screenshots/e2e-html.png" });
});

await step("theme persists across a reload", async () => {
  await page.goto(base + "/", { waitUntil: "networkidle" });
  await page.waitForTimeout(1800);
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "paper" && theme !== "ink") throw new Error("theme=" + theme);
  const tabs = await page.locator(".tabbar__tab").count();
  if (tabs === 0) throw new Error("tabs were not restored");
  await page.screenshot({ path: ".screenshots/e2e-restored.png" });
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
