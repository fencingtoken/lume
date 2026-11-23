import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import process from "node:process";

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const outDir = process.env.LUME_SHOTS ?? ".screenshots";

const scenes = [
  { name: "docs-ink-zh", query: "scene=docs&theme=ink&lang=zh" },
  { name: "docs-paper-en", query: "scene=docs&theme=paper&lang=en" },
  { name: "docs-linen-zh", query: "scene=docs&theme=linen&lang=zh" },
  { name: "docs-slate-en", query: "scene=docs&theme=slate&lang=en" },
  { name: "diff-ink", query: "scene=diff&theme=ink&lang=zh" },
  { name: "code-ink", query: "scene=code&theme=ink&lang=zh" },
  { name: "notebook-ink", query: "scene=notebook&theme=ink&lang=zh" },
  { name: "patch-ink", query: "scene=patch&theme=ink&lang=zh" },
  { name: "html-ink", query: "scene=html&theme=ink&lang=zh" },
  { name: "pdf-ink", query: "scene=pdf&theme=ink&lang=zh" },
  { name: "docx-ink", query: "scene=docx&theme=ink&lang=zh" },
  { name: "pptx-ink", query: "scene=pptx&theme=ink&lang=zh" },
  { name: "xlsx-ink", query: "scene=xlsx&theme=ink&lang=zh" },
  { name: "zip-ink", query: "scene=zip&theme=ink&lang=zh" },
  { name: "video-ink", query: "scene=video&theme=ink&lang=zh" },
  { name: "audio-ink", query: "scene=audio&theme=ink&lang=zh" },
  { name: "welcome-ink", query: "scene=welcome&theme=ink&lang=zh" },
  { name: "search-ink", query: "scene=search&theme=ink&lang=zh" },
  { name: "commit-ink", query: "scene=commit&theme=ink&lang=zh" },
  { name: "docs-paper-zh", query: "scene=docs&theme=paper&lang=zh" },
];

const requested = process.argv.slice(2).filter((value) => !value.startsWith("-"));
const selected = requested.length ? scenes.filter((scene) => requested.includes(scene.name)) : scenes;

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
for (const scene of selected) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto(base + "/?" + scene.query, { waitUntil: "networkidle" });
  await page.waitForTimeout(1400);
  await page.screenshot({ path: outDir + "/" + scene.name + ".png" });
  if (errors.length) {
    console.log("[" + scene.name + "] console errors:");
    for (const error of errors.slice(0, 8)) console.log("  " + error);
  } else {
    console.log("[" + scene.name + "] ok");
  }
  await page.close();
}
await browser.close();
