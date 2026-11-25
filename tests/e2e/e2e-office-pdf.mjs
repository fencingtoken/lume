import { animationsDone, baseUrl, getBrowser, quiet, shot, until } from "./harness.mjs";
import { mkdir } from "node:fs/promises";
import process from "node:process";

const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";

const results = [];
const errors = [];
await mkdir(outDir, { recursive: true });

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push("pageerror: " + error));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text());
});
// Count binary demo fetches to prove zoom never reloads the source document.
let demoRequests = 0;
page.on("request", (request) => {
  if (request.url().includes("/demo/")) demoRequests += 1;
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

async function openScene(scene, theme, lang) {
  await page.goto(base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang, { waitUntil: "networkidle" });
  await quiet(page);
}

async function pdfState() {
  return page.evaluate(() => {
    const stage = document.querySelector('.pdf-stage');
    const canvases = [...document.querySelectorAll('.pdf-page__canvas')];
    return {
      title: document.querySelector('.pdf-toolbar .office-toolbar__name')?.textContent?.trim() ?? null,
      meta: document.querySelector('.pdf-toolbar .office-toolbar__meta')?.textContent?.trim() ?? null,
      pageInput: document.querySelector('.pdf-pagebox__input')?.value ?? null,
      pageTotal: document.querySelector('.pdf-pagebox__total')?.textContent?.trim() ?? null,
      pct: document.querySelector('.pdf-toolbar__pct')?.textContent?.trim() ?? null,
      pages: document.querySelectorAll('.pdf-page').length,
      scrollTop: stage ? stage.scrollTop : -1,
      scrollWidth: stage ? stage.scrollWidth : 0,
      clientWidth: stage ? stage.clientWidth : 0,
      canvases: canvases.map((canvas) => ({
        w: canvas.width,
        h: canvas.height,
        ready: canvas.classList.contains('is-ready'),
      })),
      pageBoxes: [...document.querySelectorAll('.pdf-page')].map((el) => ({
        w: Math.round(el.getBoundingClientRect().width),
        h: Math.round(el.getBoundingClientRect().height),
      })),
    };
  });
}

async function docxState() {
  return page.evaluate(() => {
    const stage = document.querySelector('.docx-stage');
    const content = document.querySelector('.docx-content');
    const sections = [...document.querySelectorAll('.docx-content section.docx')];
    const bullet = document.querySelector('.docx-content p.docx_listbullet');
    return {
      title: document.querySelector('.docx-toolbar .office-toolbar__name')?.textContent?.trim() ?? null,
      meta: document.querySelector('.docx-toolbar .office-toolbar__meta')?.textContent?.trim() ?? null,
      pct: document.querySelector('.docx-toolbar__pct')?.textContent?.trim() ?? null,
      pageCount: document.querySelector('.docx-pagecount')?.textContent?.trim() ?? null,
      sections: sections.length,
      sectionWidth: sections[0] ? Math.round(sections[0].getBoundingClientRect().width) : 0,
      sectionHeight: sections[0] ? Math.round(sections[0].getBoundingClientRect().height) : 0,
      transform: content ? getComputedStyle(content).transform : null,
      scalerWidth: Math.round(document.querySelector('.docx-scaler')?.getBoundingClientRect().width ?? 0),
      stageWidth: stage ? stage.clientWidth : 0,
      stageScrollWidth: stage ? stage.scrollWidth : 0,
      bulletContent: bullet ? getComputedStyle(bullet, '::before').content : null,
      hasState: Boolean(document.querySelector('.docx-state')),
    };
  });
}

async function pdfPct() {
  return (await pdfState()).pct;
}

// Zoom buttons re-render asynchronously; wait for the percentage to move and
// for the re-rendered pages to stop changing.
async function clickZoom(label) {
  const before = await pdfPct();
  await page.locator('button[aria-label="' + label + '"]').click();
  await until(async () => {
    if ((await pdfPct()) === before) throw new Error(label + " did not change the zoom from " + before);
  }).catch(() => {});
  await quiet(page, { idleMs: 200 });
}

async function gotoPdfPage(number) {
  await page.locator(".pdf-pagebox__input").click();
  await page.locator(".pdf-pagebox__input").fill(String(number));
  await page.keyboard.press("Enter");
  await until(async () => {
    const state = await pdfState();
    if (state.pageInput !== String(number)) throw new Error("page input=" + state.pageInput);
  }).catch(() => {});
  // Page jumps scroll smoothly; the scroll position is checked afterwards.
  await animationsDone(page);
  await quiet(page, { idleMs: 200 });
}

function scaleOf(transform) {
  if (!transform || transform === 'none') return 1;
  const match = transform.match(/matrix\(([\d.]+),/);
  return match ? Number(match[1]) : 1;
}

await openScene("pdf", "ink", "zh");

await step("pdf toolbar exposes title, page count and zoom", async () => {
  await page.locator(".pdf-page").first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll(".pdf-page__canvas.is-ready").length >= 1, null, { timeout: 15000 });
  const state = await pdfState();
  if (!state.title || !state.title.includes("lume-overview.pdf")) throw new Error("title=" + state.title);
  if (state.pages !== 3) throw new Error("pages=" + state.pages);
  if (state.pageTotal !== "/ 3") throw new Error("total=" + state.pageTotal);
  if (state.pageInput !== "1") throw new Error("page input=" + state.pageInput);
  if (!state.pct || !state.pct.endsWith("%")) throw new Error("pct=" + state.pct);
  if (!state.meta || !state.meta.includes("3")) throw new Error("meta=" + state.meta);
});

await step("pdf paints retina canvases and reserves every page box", async () => {
  const state = await pdfState();
  if (state.canvases.length !== 3) throw new Error("canvases=" + state.canvases.length);
  const first = state.canvases[0];
  if (!first.ready || first.w < 1000 || first.h < 1000) throw new Error("first canvas=" + JSON.stringify(first));
  if (state.pageBoxes.some((box) => box.h < 500)) throw new Error("page boxes=" + JSON.stringify(state.pageBoxes));
  const fitPct = Number.parseInt(state.pct, 10);
  if (!(fitPct >= 100)) throw new Error("fit width should fill the stage, got " + state.pct);
});

await step("pdf page navigation scrolls and updates the indicator", async () => {
  await page.locator('button[aria-label="下一页"]').click();
  await until(async () => {
    const state = await pdfState();
    if (state.pageInput !== "2") throw new Error("page input=" + state.pageInput);
    if (!(state.scrollTop > 200)) throw new Error("scrollTop=" + state.scrollTop);
  });
});

await step("pdf page input jumps to a page and renders it lazily", async () => {
  const before = await pdfState();
  await page.locator(".pdf-pagebox__input").click();
  await page.locator(".pdf-pagebox__input").fill("3");
  await page.keyboard.press("Enter");
  await until(async () => {
    const state = await pdfState();
    if (state.pageInput !== "3") throw new Error("page input=" + state.pageInput);
    if (!(state.scrollTop > before.scrollTop)) throw new Error("did not scroll down");
  });
  await page.waitForFunction(() => document.querySelectorAll(".pdf-page__canvas.is-ready").length >= 1, null, { timeout: 10000 });
});

await step("pdf zoom out/in/fit/actual are consistent", async () => {
  await page.locator('button[aria-label="实际大小"]').click();
  await until(async () => {
    const pct = await pdfPct();
    if (pct !== "100%") throw new Error("actual size pct=" + pct);
  });
  await clickZoom("放大");
  let state = await pdfState();
  if (state.pct !== "125%") throw new Error("zoom in pct=" + state.pct);
  await clickZoom("缩小");
  await clickZoom("适应宽度");
  state = await pdfState();
  if (!(Number.parseInt(state.pct, 10) >= 100)) throw new Error("fit pct=" + state.pct);
});

await step("pdf zoom keeps the current page anchored", async () => {
  await gotoPdfPage(2);
  await clickZoom("放大");
  await animationsDone(page);
  const state = await pdfState();
  if (state.pageInput !== "2") throw new Error("lost page after zoom: " + state.pageInput);
});

await step("pdf deep zoom stays within the canvas memory budget", async () => {
  // React StrictMode may double-invoke the dev fetch; zoom must not add any.
  const fetchesBeforeZoom = demoRequests;
  for (let index = 0; index < 4; index += 1) {
    await clickZoom("放大");
  }
  const state = await until(async () => {
    const current = await pdfState();
    if (!current.canvases.some((canvas) => canvas.ready && canvas.w > 0)) throw new Error("no painted canvas at deep zoom");
    return current;
  }, { timeout: 10000 });
  const painted = state.canvases.filter((canvas) => canvas.ready && canvas.w > 0);
  if (painted.length === 0) throw new Error("no painted canvas at deep zoom");
  for (const canvas of painted) {
    const pixels = canvas.w * canvas.h;
    if (pixels > 8_400_000) throw new Error("canvas too large: " + canvas.w + "x" + canvas.h);
  }
  // The document is parsed once and reused for every zoom step.
  if (demoRequests !== fetchesBeforeZoom) throw new Error("document refetched during zoom");
});

await step("pdf returns to page one and captures the ink screenshot", async () => {
  await clickZoom("适应宽度");
  await gotoPdfPage(1);
  const state = await pdfState();
  if (state.pageInput !== "1") throw new Error("page input=" + state.pageInput);
  await page.waitForFunction(() => document.querySelector('.pdf-page__canvas.is-ready') !== null, null, { timeout: 10000 });
  await shot(page, { path: outDir + "/pdf-ink-2x.png" });
});

await step("pdf toolbar survives the 980px minimum window", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await quiet(page, { idleMs: 200 });
  const metrics = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    stageWidth: document.querySelector('.pdf-stage')?.clientWidth ?? 0,
    stageScrollWidth: document.querySelector('.pdf-stage')?.scrollWidth ?? 0,
  }));
  if (metrics.overflow > 2) throw new Error("horizontal overflow " + metrics.overflow);
  if (metrics.stageWidth < 300) throw new Error("stage collapsed: " + metrics.stageWidth);
  await page.locator('button[aria-label="下一页"]').waitFor({ timeout: 3000 });
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("pdf paper theme / english copy", async () => {
  await openScene("pdf", "paper", "en");
  await page.locator(".pdf-page").first().waitFor({ timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll(".pdf-page__canvas.is-ready").length >= 1, null, { timeout: 15000 });
  const state = await pdfState();
  if (!state.meta || !state.meta.toLowerCase().includes("pages")) throw new Error("meta=" + state.meta);
  await shot(page, { path: outDir + "/pdf-paper-en-2x.png" });
});

await openScene("docx", "ink", "zh");

await step("docx renders a paper page with page count and zoom", async () => {
  await page.locator(".docx-content section.docx").first().waitFor({ timeout: 25000 });
  // docx-preview lays the document out after inserting it.
  await quiet(page, { idleMs: 200 });
  const state = await docxState();
  if (!state.title || !state.title.includes("spec.docx")) throw new Error("title=" + state.title);
  if (state.sections < 1) throw new Error("sections=" + state.sections);
  if (state.sectionWidth < 600 || state.sectionWidth > 1400) throw new Error("section width=" + state.sectionWidth);
  if (state.sectionHeight < 700) throw new Error("section height=" + state.sectionHeight);
  if (state.pageCount !== "1 / 1") throw new Error("page count=" + state.pageCount);
  if (!state.meta || !state.meta.includes("36")) throw new Error("meta=" + state.meta);
  if (state.hasState) throw new Error("loading state still mounted");
});

await step("docx bullets use a real glyph, not the Symbol fallback", async () => {
  const state = await docxState();
  if (!state.bulletContent || !state.bulletContent.includes("•")) throw new Error("bullet content=" + state.bulletContent);
});

await step("docx zoom scales with one transform instead of re-layout", async () => {
  const before = await docxState();
  const docxFetches = demoRequests;
  await page.locator('button[aria-label="放大"]').click();
  const beforeScale = scaleOf(before.transform);
  await until(async () => {
    const zoomed = await docxState();
    const afterScale = scaleOf(zoomed.transform);
    if (!(afterScale > beforeScale + 0.01)) throw new Error("scale " + beforeScale + " -> " + afterScale);
    if (zoomed.sectionWidth <= before.sectionWidth) throw new Error("section did not scale");
    if (zoomed.scalerWidth <= before.scalerWidth) throw new Error("scaler did not reserve space");
  });
  await animationsDone(page);
  await page.locator('button[aria-label="适应宽度"]').click();
  await until(async () => {
    const fitted = await docxState();
    if (Math.abs(scaleOf(fitted.transform) - beforeScale) > 0.01) {
      throw new Error("fit did not restore: " + scaleOf(fitted.transform) + " vs " + beforeScale);
    }
  });
  if (demoRequests !== docxFetches) throw new Error("document refetched during zoom");
});

await step("docx fits the stage and captures the ink screenshot", async () => {
  const state = await docxState();
  const margin = state.stageWidth - state.sectionWidth;
  if (margin < 20 || margin > 140) throw new Error("unexpected fit margin " + margin);
  await page.locator(".docx-stage").hover();
  await shot(page, { path: outDir + "/docx-ink-2x.png" });
});

await step("docx paper theme / english copy", async () => {
  await openScene("docx", "paper", "en");
  await page.locator(".docx-content section.docx").first().waitFor({ timeout: 25000 });
  await quiet(page, { idleMs: 200 });
  const state = await docxState();
  if (!state.meta || !state.meta.toLowerCase().includes("read-only")) throw new Error("meta=" + state.meta);
  await shot(page, { path: outDir + "/docx-paper-en-2x.png" });
});

// Error states: serve a corrupt asset so both viewers must recover gracefully.
async function openWithBrokenAsset(scene) {
  const broken = await context.newPage();
  broken.on("pageerror", (error) => errors.push("pageerror(" + scene + "): " + error));
  broken.on("console", (message) => {
    if (message.type() === "error") errors.push("console(" + scene + "): " + message.text());
  });
  await broken.route("**/demo/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/octet-stream", body: "this is not a document" }),
  );
  await broken.goto(base + "/?scene=" + scene + "&theme=ink&lang=zh", { waitUntil: "networkidle" });
  await broken.locator("[role=alert]").waitFor({ timeout: 20000 });
  return broken;
}

await step("pdf corrupt file shows the error state with recovery actions", async () => {
  const broken = await openWithBrokenAsset("pdf");
  const title = await broken.locator(".office-state__title").innerText();
  if (!title.includes("无法打开这个 PDF")) throw new Error("title=" + title);
  const detail = (await broken.locator(".office-state__detail").innerText()).trim();
  if (!detail) throw new Error("missing error detail");
  const actions = await broken.locator(".office-state__actions button").count();
  if (actions < 2) throw new Error("actions=" + actions);
  await shot(broken, { path: outDir + "/pdf-error-ink-2x.png" });
  await broken.close();
});

await step("docx corrupt file shows the error state with recovery actions", async () => {
  const broken = await openWithBrokenAsset("docx");
  const title = await broken.locator(".office-state__title").innerText();
  if (!title.includes("无法渲染这个 .docx")) throw new Error("title=" + title);
  const actions = await broken.locator(".office-state__actions button").count();
  if (actions < 2) throw new Error("actions=" + actions);
  await shot(broken, { path: outDir + "/docx-error-ink-2x.png" });
  await broken.close();
});

// Loading states: delay the asset so the calm placeholder is visible.
async function openWithSlowAsset(scene) {
  const slow = await context.newPage();
  slow.on("pageerror", (error) => errors.push("pageerror(" + scene + "-loading): " + error));
  slow.on("console", (message) => {
    if (message.type() === "error") errors.push("console(" + scene + "-loading): " + message.text());
  });
  await slow.route("**/demo/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1800));
    await route.continue();
  });
  await slow.goto(base + "/?scene=" + scene + "&theme=ink&lang=zh", { waitUntil: "domcontentloaded" });
  await slow.locator(".office-state[role=status]").waitFor({ timeout: 10000 });
  return slow;
}

await step("pdf loading state is calm and labelled", async () => {
  const slow = await openWithSlowAsset("pdf");
  const text = await slow.locator(".office-state__detail").innerText();
  if (!text.includes("正在渲染 PDF")) throw new Error("label=" + text);
  const pageBoxes = await slow.locator(".pdf-page").count();
  if (pageBoxes !== 0) throw new Error("pages mounted while loading");
  await shot(slow, { path: outDir + "/pdf-loading-ink-2x.png" });
  await slow.close();
});

await step("docx loading state is calm and labelled", async () => {
  const slow = await openWithSlowAsset("docx");
  const text = await slow.locator(".office-state__detail").innerText();
  if (!text.includes("正在渲染文档")) throw new Error("label=" + text);
  await shot(slow, { path: outDir + "/docx-loading-ink-2x.png" });
  await slow.close();
});

await browser.close();

const failed = results.filter((item) => !item.ok);
if (errors.length) {
  console.log("\nconsole output:");
  for (const error of errors.slice(0, 12)) console.log("  " + error);
}
console.log("\n" + results.length + " checks, " + failed.length + " failed, " + errors.length + " console errors");
if (failed.length || errors.length) process.exit(1);
