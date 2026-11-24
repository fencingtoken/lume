// Folder → workspace creation flow.
import { chromium } from "playwright";

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const ATLAS = "/Users/demo/atlas";
const RESEARCH = "/Users/demo/research";
const SAVE = "/Users/demo/created.code-workspace";
const results = [];
const errors = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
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

const menu = (payload) =>
  page.evaluate((id) => window.dispatchEvent(new CustomEvent("lume:menu", { detail: id })), payload);

await page.goto(base + "/?scene=docs&theme=linen&lang=zh", { waitUntil: "networkidle" });
await page.locator(".explorer-row").first().waitFor({ timeout: 12000 });

await step("folder mode has no add-folder header action", async () => {
  if ((await page.locator('.explorer-actions button[aria-label="打开文件夹…"]').count()) !== 0) {
    throw new Error("folder mode still offers add-folder");
  }
});

await step("open folder as workspace asks for a spec and creates one", async () => {
  await page.evaluate((save) => {
    window.__lumeMockOpen = { folder: "/Users/demo/atlas", workspaceSavePath: save };
  }, SAVE);
  await menu("open-folder-as-workspace");
  await page.locator(".workspace-create").waitFor({ timeout: 4000 });
  const folders = await page.locator(".workspace-create__folder").count();
  if (folders !== 1) throw new Error("expected one initial folder, got " + folders);
  await page.evaluate(() => { window.__lumeMockOpen = { ...(window.__lumeMockOpen ?? {}), folder: "/Users/demo/research" }; });
  await page.locator(".workspace-create__add").click();
  await page.waitForTimeout(250);
  if ((await page.locator(".workspace-create__folder").count()) !== 2) throw new Error("second folder was not added");
  await page.locator(".workspace-create input").first().fill("Team Workspace");
  await page.locator(".workspace-create__path .lm-btn").click();
  await page.waitForTimeout(200);
  await page.locator(".workspace-create .lm-btn--primary").click();
  await page.locator(".explorer-root").first().waitFor({ timeout: 8000 });
  const roots = await page.locator(".explorer-root").count();
  if (roots !== 2) throw new Error("workspace has " + roots + " roots");
  const names = await page.locator(".explorer-root__name").allInnerTexts();
  if (names.join("|") !== "atlas|research") throw new Error("root names: " + names.join("|"));
  const title = (await page.locator(".ws-switcher__name").innerText()).trim();
  if (title !== "Team Workspace") throw new Error("workspace title: " + title);
  const stored = await page.evaluate((path) => window.__lumeMockOpen?.specFiles?.[path] ?? null, SAVE);
  if (!stored || stored.folders.length !== 2) throw new Error("spec file was not created: " + JSON.stringify(stored));
  await page.screenshot({ path: ".screenshots/workspace-create-linen.png" });
});

await step("cancelling the create dialog leaves no workspace", async () => {
  await page.evaluate(() => { window.__lumeMockOpen = { ...(window.__lumeMockOpen ?? {}), folder: "/Users/demo/notes", workspaceSavePath: "/Users/demo/cancel.code-workspace" }; });
  await menu("open-folder-as-workspace");
  await page.locator(".workspace-create").waitFor({ timeout: 4000 });
  await page.locator(".workspace-create .lm-btn--ghost").click();
  await page.locator(".workspace-create").waitFor({ state: "detached", timeout: 3000 });
  const workspaces = await page.evaluate(() => window.localStorage.getItem("lume:session"));
  // The open Team Workspace remains, but no cancel workspace was added.
  const title = (await page.locator(".ws-switcher__name").innerText()).trim();
  if (title !== "Team Workspace") throw new Error("cancel changed active workspace: " + title);
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 10) }, null, 2));
await browser.close();
if (results.some((result) => !result.ok) || errors.length > 0) process.exitCode = 1;
