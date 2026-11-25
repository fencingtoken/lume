// Word highlight: opening a file leaves the caret on its first word, which must
// not paint every other occurrence (highlightWordAroundCursor stays off), while
// an explicit selection still marks its whole-word matches.
import { baseUrl as base, getBrowser, shot } from "./harness.mjs";

const results = [];
const errors = [];

const browser = await getBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}

await page.goto(base + "/?scene=code&theme=paper&lang=zh", { waitUntil: "networkidle" });

await step("caret on the first word does not highlight its other occurrences", async () => {
  await page.keyboard.press("Meta+p");
  const input = page.locator(".quickopen input").first();
  await input.waitFor({ timeout: 4000 });
  await input.fill("Button.tsx");
  await page.locator(".quickopen", { hasText: "Button.tsx" }).first().waitFor({ timeout: 4000 });
  await page.keyboard.press("Enter");
  await page.locator('.tabbar__tab[aria-selected="true"]', { hasText: "Button.tsx" }).first().waitFor({ timeout: 6000 });
  await page.locator(".cm-content .cm-line").first().waitFor({ timeout: 6000 });
  const matches = await page.locator(".cm-selectionMatch").count();
  if (matches !== 0) throw new Error("unexpected selection matches: " + matches);
});
await shot(page, { path: ".screenshots/word-highlight-fixed.png" });

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 12) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
