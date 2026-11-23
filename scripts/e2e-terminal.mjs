import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const shots = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const errors = [];

await mkdir(shots, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    const line = String(error).split("\n")[0];
    results.push({ name, ok: false, error: line });
    console.log("FAIL " + name + " :: " + line);
  }
}

async function openScene(query) {
  await page.goto(base + "/?" + query, { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
}

await openScene("scene=docs&theme=ink&lang=en");

await step("activity rail opens the terminal drawer", async () => {
  await page.locator('.activity-rail button[aria-label="Terminal"]').click();
  const root = page.locator(".terminal-root");
  await root.waitFor({ timeout: 4000 });
  const mode = await root.getAttribute("data-terminal-mode");
  if (mode !== "desktop-only") throw new Error("expected desktop-only mode, got " + mode);
  const state = page.locator(".terminal-desktop-only");
  await state.waitFor({ timeout: 3000 });
  const text = await state.innerText();
  if (!/desktop app/i.test(text) || !/mock backend/i.test(text)) {
    throw new Error("desktop-only copy missing: " + JSON.stringify(text));
  }
  if ((await page.locator(".xterm").count()) !== 0) throw new Error("browser mock mounted a fake shell");
  const docked = await page.locator(".app-terminal").isVisible();
  if (!docked) throw new Error("drawer is not docked at the bottom");
});

await step("Meta+J toggles the drawer", async () => {
  await page.keyboard.press("Meta+J");
  await page.locator(".terminal-root").waitFor({ state: "detached", timeout: 3000 });
  await page.keyboard.press("Meta+J");
  await page.locator(".terminal-desktop-only").waitFor({ timeout: 3000 });
});

await step("toolbar close button dismisses the drawer", async () => {
  await page.locator('.terminal-root button[aria-label="Close terminal"]').click();
  await page.locator(".terminal-root").waitFor({ state: "detached", timeout: 3000 });
});

await step("ink theme screenshot", async () => {
  await page.keyboard.press("Meta+J");
  await page.locator(".terminal-desktop-only").waitFor({ timeout: 3000 });
  await page.mouse.move(720, 420);
  await page.waitForTimeout(500);
  await page.screenshot({ path: shots + "/terminal-ink.png" });
});

await step("terminal height survives a reopen", async () => {
  const height = await page.evaluate(() => {
    const drawer = document.querySelector(".app-terminal");
    return drawer ? drawer.getBoundingClientRect().height : 0;
  });
  if (height < 140 || height > 640) throw new Error("terminal height out of range: " + height);
});

await openScene("scene=docs&theme=paper&lang=zh");

await step("paper theme renders the Chinese desktop-only state", async () => {
  await page.keyboard.press("Meta+J");
  const state = page.locator(".terminal-desktop-only");
  await state.waitFor({ timeout: 3000 });
  const text = await state.innerText();
  if (!text.includes("桌面")) throw new Error("missing Chinese copy: " + JSON.stringify(text));
  await page.mouse.move(720, 420);
  await page.waitForTimeout(500);
  await page.screenshot({ path: shots + "/terminal-paper.png" });
});

await step("themes stay in sync while the drawer is open", async () => {
  await page.keyboard.press("Meta+J");
  await page.locator(".terminal-root").waitFor({ state: "detached", timeout: 3000 });
  await page.keyboard.press("Meta+J");
  await page.locator(".terminal-root").waitFor({ timeout: 3000 });
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  if (theme !== "paper") throw new Error("theme changed unexpectedly: " + theme);
});

await step("no console errors", async () => {
  if (errors.length) throw new Error(errors.slice(0, 4).join(" | "));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();