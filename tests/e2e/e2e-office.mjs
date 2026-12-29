// Office and archive viewers: PDF/DOCX, PPTX/ZIP, XLSX and the ZIP folder tree.
// Each suite is one former script with its own context; run one alone with
// LUME_E2E_GREP=<suite> node tests/e2e/e2e-office.mjs or node tests/e2e/run-all.mjs <suite>.
import * as harness from "./harness.mjs";
import * as mod_node_fs_promises from "node:fs/promises";
import * as mod_node_process from "node:process";
import * as mod_node_module from "node:module";
import * as mod_jszip from "jszip";

await harness.suite("office-pdf", async () => {
const { animationsDone, baseUrl, getBrowser, quiet, shot, until, gotoApp } = harness;
const { mkdir } = mod_node_fs_promises;
const process = mod_node_process.default;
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
  await gotoApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang);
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
  await gotoApp(broken, base + "/?scene=" + scene + "&theme=ink&lang=zh");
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
  // Hold the asset until the page closes, so the loading state stays up for
  // as long as the checks need it instead of for a fixed 1.8 s.
  const released = new Promise((resolve) => slow.once("close", resolve));
  await slow.route("**/demo/**", async (route) => {
    await released;
    await route.continue().catch(() => {});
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
if (failed.length || errors.length) harness.markFailed();
});

await harness.suite("office-archive", async () => {
const { readFile } = mod_node_fs_promises;
const { animationsDone, baseUrl, frames, getBrowser, quiet, shot, until, gotoApp } = harness;
const process = mod_node_process.default;
const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const errors = [];
let coverBlobUrl = null;
let activeStep = "boot";

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
// Record revocations instead of probing a dead blob URL (a failed fetch would log a network error).
await context.addInitScript(() => {
  const original = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (url) => {
    window.__revokedBlobUrls = window.__revokedBlobUrls || [];
    window.__revokedBlobUrls.push(String(url));
    return original(url);
  };
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") {
    const location = message.location();
    errors.push("[" + activeStep + "] " + message.text() + (location.url ? " @ " + location.url : ""));
  }
});
page.on("requestfailed", (request) => {
  // Leaving a scene cancels its lazy modules that are still loading (vite
  // serves each source file as its own script); that abort is not an app error.
  // Chromium reports it as net::ERR_ABORTED, WebKit as "cancelled".
  if (request.resourceType() === "script" && ["net::ERR_ABORTED", "cancelled"].includes(request.failure()?.errorText)) return;
  errors.push("[" + activeStep + "] requestfailed: " + request.url() + " " + (request.failure()?.errorText ?? "unknown"));
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function channel(value) {
  const match = String(value).match(/\d+(?:\.\d+)?/g);
  if (!match || match.length < 3) throw new Error("not an rgb color: " + value);
  return match.slice(0, 3).map(Number);
}

function luminance(value) {
  const [r, g, b] = channel(value);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function percentValue(text) {
  const match = String(text).match(/(\d+)%/);
  return match ? Number(match[1]) : NaN;
}

async function step(name, fn) {
  activeStep = name;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}

// Waits for the scene's viewer to report content (or a state card), then
// for rendering and entrance transitions to settle.
async function go(scene, theme, lang) {
  await gotoApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang);
  const ready = scene === "pptx" ? ".pptx-counter" : ".zip-row, .office-state__title";
  await page.locator(ready).first().waitFor({ timeout: 20000 }).catch(() => {});
  if (scene === "pptx") await until(async () => assert(await pptxLayout(), "slide layout missing"), { timeout: 20000 }).catch(() => {});
  await quiet(page, { idleMs: 200 });
  await animationsDone(page);
}

async function pptxLayout() {
  return page.evaluate(() => {
    const stage = document.querySelector(".pptx-stage");
    const slide = document.querySelector(".pptx-preview-slide-wrapper");
    const wrapper = document.querySelector(".pptx-preview-wrapper");
    if (!stage || !slide || !wrapper) return null;
    const stageRect = stage.getBoundingClientRect();
    const slideRect = slide.getBoundingClientRect();
    const background = slide.querySelector(".slide-background");
    const texts = [...slide.querySelectorAll(".text-wrapper span")]
      .filter((node) => node.textContent && node.textContent.trim())
      .map((node) => {
        const style = getComputedStyle(node);
        return {
          text: node.textContent.trim(),
          color: style.color,
          fontSize: parseFloat(style.fontSize),
          fontFamily: style.fontFamily,
        };
      });
    return {
      stageWidth: Math.round(stageRect.width),
      stageHeight: Math.round(stageRect.height),
      slideWidth: Math.round(slideRect.width),
      slideHeight: Math.round(slideRect.height),
      leftMargin: Math.round(slideRect.left - stageRect.left),
      rightMargin: Math.round(stageRect.right - slideRect.right),
      stageScrollWidth: stage.scrollWidth,
      stageClientWidth: stage.clientWidth,
      background: background ? getComputedStyle(background).backgroundColor : null,
      wrapperOverflow: getComputedStyle(wrapper).overflowY,
      wrapperScrollHeight: wrapper.scrollHeight,
      wrapperClientHeight: wrapper.clientHeight,
      texts,
    };
  });
}

async function textColors() {
  return page.evaluate(() => {
    const slide = document.querySelector(".pptx-preview-slide-wrapper");
    if (!slide) return [];
    return [...slide.querySelectorAll(".text-wrapper span")]
      .filter((node) => node.textContent && node.textContent.trim())
      .map((node) => {
        const style = getComputedStyle(node);
        return {
          text: node.textContent.trim(),
          color: style.color,
          fontSize: parseFloat(style.fontSize),
          fontFamily: style.fontFamily,
        };
      });
  });
}

// Patch the encrypted flag into every local/central ZIP header so JSZip rejects the archive.
function markEncrypted(bytes) {
  const copy = Buffer.from(bytes);
  for (let offset = 0; offset < copy.length - 4; offset += 1) {
    if (copy.readUInt32LE(offset) === 0x04034b50) {
      copy.writeUInt16LE(copy.readUInt16LE(offset + 6) | 0x0001, offset + 6);
    } else if (copy.readUInt32LE(offset) === 0x02014b50) {
      copy.writeUInt16LE(copy.readUInt16LE(offset + 8) | 0x0001, offset + 8);
    }
  }
  return copy;
}

await step("PPTX ink: slide 1 uses its own background, styled text and centered fit", async () => {
  await go("pptx", "ink", "zh");
  const counter = await page.locator(".pptx-counter").textContent();
  assert(counter && counter.includes("1") && counter.includes("3"), "counter=" + counter);
  const layout = await pptxLayout();
  assert(layout, "slide layout missing");
  assert(layout.background === "rgb(14, 16, 21)", "slide background=" + layout.background);
  assert(Math.abs(layout.leftMargin - layout.rightMargin) <= 2, "unbalanced margins " + layout.leftMargin + "/" + layout.rightMargin);
  assert(layout.wrapperScrollHeight <= layout.wrapperClientHeight + 1, "inner scrollbar " + layout.wrapperScrollHeight + "/" + layout.wrapperClientHeight);
  assert(layout.wrapperOverflow === "visible", "wrapper overflow=" + layout.wrapperOverflow);
  const title = layout.texts.find((entry) => entry.text === "Lume");
  assert(title, "slide title missing");
  assert(luminance(title.color) > 200, "title color too dark: " + title.color);
  assert(title.fontSize >= 76, "title font size=" + title.fontSize);
  assert(/Georgia/i.test(title.fontFamily), "title font=" + title.fontFamily);
  const subtitle = layout.texts.find((entry) => entry.text.includes("Read what matters"));
  assert(subtitle && luminance(subtitle.color) > 120, "subtitle missing or too dark");
  await shot(page, { path: outDir + "/office-pptx-ink-1.png" });
});

await step("PPTX ink: next/prev keep one slide in the DOM and update the indicator", async () => {
  await page.locator('[aria-label="下一张"]').click();
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("2"), "counter did not advance");
  });
  let layout = await pptxLayout();
  assert(layout && layout.background === "rgb(244, 239, 230)", "slide 2 background=" + layout?.background);
  let texts = await textColors();
  const accent = texts.find((entry) => entry.text === "from writing to reading.");
  assert(accent && luminance(accent.color) < 160 && luminance(accent.color) > 60, "accent line color=" + accent?.color);
  assert((await page.locator(".pptx-preview-slide-wrapper").count()) === 1, "more than one slide in the DOM");
  await shot(page, { path: outDir + "/office-pptx-ink-2.png" });
  await page.locator('[aria-label="下一张"]').click();
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("3"), "counter did not reach 3");
  });
  await shot(page, { path: outDir + "/office-pptx-ink-3.png" });
  await page.locator('[aria-label="上一张"]').click();
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("2"), "counter did not go back");
  });
});

await step("PPTX ink: zoom changes transform and fit restores equal margins", async () => {
  const initialPercent = percentValue(await page.locator(".pptx-zoom").textContent());
  await page.locator('[aria-label="放大"]').click();
  let zoomText;
  await until(async () => {
    zoomText = await page.locator(".pptx-zoom").textContent();
    assert(percentValue(zoomText) > initialPercent, "zoom percentage=" + zoomText);
  });
  let layout = await pptxLayout();
  assert(layout && layout.stageScrollWidth > layout.stageClientWidth, "zoomed slide does not scroll");
  await shot(page, { path: outDir + "/office-pptx-zoom.png" });
  await page.locator('[aria-label="适应宽度"]').click();
  await until(async () =>
    assert(percentValue(await page.locator(".pptx-zoom").textContent()) === initialPercent, "fit did not reset zoom"),
  );
  await quiet(page, { idleMs: 150 });
  await animationsDone(page);
  layout = await pptxLayout();
  assert(percentValue(await page.locator(".pptx-zoom").textContent()) === initialPercent, "fit did not reset zoom");
  assert(layout && Math.abs(layout.leftMargin - layout.rightMargin) <= 2, "fit margins unbalanced");
  assert(layout && layout.slideWidth < layout.stageWidth, "slide not fully visible after fit");
});

await step("PPTX ink: keyboard navigation covers first/last", async () => {
  await page.locator(".pptx-stage").focus();
  await page.keyboard.press("End");
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("3"), "End did not go to last slide");
  });
  await page.keyboard.press("Home");
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("1"), "Home did not go to first slide");
  });
  await page.keyboard.press("ArrowRight");
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("2"), "ArrowRight did not advance");
  });
});

await step("PPTX paper: light theme keeps slide surface and readable text", async () => {
  await go("pptx", "paper", "en");
  const layout = await pptxLayout();
  assert(layout, "slide layout missing");
  assert(Math.abs(layout.leftMargin - layout.rightMargin) <= 2, "unbalanced margins " + layout.leftMargin + "/" + layout.rightMargin);
  const title = layout.texts.find((entry) => entry.text === "Lume");
  assert(title && luminance(title.color) > 200, "paper slide 1 title color=" + title?.color);
  await shot(page, { path: outDir + "/office-pptx-paper-1.png" });
  await page.locator('[aria-label="Next slide"]').click();
  await until(async () => assert((await page.locator(".pptx-counter").textContent()).includes("2"), "counter did not advance"));
  await quiet(page, { idleMs: 150 });
  await animationsDone(page);
  const texts = await textColors();
  const heading = texts.find((entry) => entry.text === "The bottleneck moved");
  assert(heading && luminance(heading.color) < 90, "paper slide 2 heading color=" + heading?.color);
  await shot(page, { path: outDir + "/office-pptx-paper-2.png" });
  await page.locator('[aria-label="Next slide"]').click();
  await until(async () => {
    assert((await page.locator(".pptx-counter").textContent()).includes("3"), "paper counter did not reach 3");
  });
  await shot(page, { path: outDir + "/office-pptx-paper-3.png" });
});

await step("ZIP ink: tree starts collapsed, header counts and text preview", async () => {
  await go("zip", "ink", "zh");
  const rows = await page.locator(".zip-row").count();
  assert(rows === 5, "root row count=" + rows);
  const meta = (await page.locator(".office-toolbar__meta").textContent()) ?? "";
  assert(meta.includes("9") && meta.includes("10"), "entry count=" + meta);
  const collapsed = await page.locator('.zip-row--dir[aria-expanded="false"]').count();
  assert(collapsed === 4, "collapsed folders=" + collapsed);
  assert((await page.locator('.zip-row[data-path="docs/notes.md"]').count()) === 0, "nested row visible while collapsed");
  const selected = await page.locator(".zip-row.is-selected").getAttribute("data-path");
  assert(selected === "README.md", "default selection=" + selected);
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  const text = await page.locator(".zip-text").textContent();
  assert(text.includes("Lume review bundle"), "README text missing");
  await shot(page, { path: outDir + "/office-zip-ink-tree.png" });
});

await step("ZIP ink: expand a folder, preview an image and revoke its blob on entry change", async () => {
  await page.locator('.zip-row[data-path="assets"]').click();
  await until(async () => {
    assert((await page.locator('.zip-row[data-path="assets"]').getAttribute("aria-expanded")) === "true", "assets did not expand");
  });
  await page.locator('.zip-row[data-path="assets/cover.png"]').click();
  await page.locator(".zip-image").waitFor({ state: "visible" });
  const blobUrl = await page.locator(".zip-image").getAttribute("src");
  assert(blobUrl && blobUrl.startsWith("blob:"), "image src=" + blobUrl);
  await shot(page, { path: outDir + "/office-zip-ink-image.png" });
  coverBlobUrl = blobUrl;
  await page.locator('.zip-row[data-path="README.md"]').click();
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  await page.waitForFunction(
    (url) => (window.__revokedBlobUrls || []).includes(url),
    coverBlobUrl,
    { timeout: 4000 },
  );
  await shot(page, { path: outDir + "/office-zip-ink-text.png" });
});

await step("ZIP ink: filter, folder expansion and keyboard focus", async () => {
  const filter = page.locator(".zip-list input");
  await filter.fill("notes");
  let filtered;
  await until(async () => {
    filtered = await page.locator(".zip-row").count();
    assert(filtered === 1, "filtered rows=" + filtered);
  });
  await page.locator('.zip-row[data-path="docs/notes.md"]').click();
  await page.waitForFunction(
    () => (document.querySelector(".zip-text")?.textContent ?? "").includes("Review notes"),
    null,
    { timeout: 5000 },
  );
  await filter.fill("");
  await frames(page);
  await page.locator('.zip-row[data-path="docs"]').click();
  await until(async () => {
    assert((await filter.inputValue()) === "", "folder click should expand, not rewrite the filter");
    assert((await page.locator('.zip-row[data-path="docs"]').getAttribute("aria-expanded")) === "true", "docs did not expand");
  });
  await page.locator('.zip-row[data-path="src"]').click();
  await page.locator('.zip-row[data-path="src/demo.ts"]').waitFor({ timeout: 4000 });
  await page.locator('.zip-row[data-path="src/demo.ts"]').click();
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  const before = await page.locator(".zip-row.is-focused").getAttribute("data-path");
  await page.locator(".zip-list__scroll").focus();
  await page.keyboard.press("ArrowUp");
  let after;
  await until(async () => {
    after = await page.locator(".zip-row.is-focused").getAttribute("data-path");
    assert(before !== after, "ArrowUp did not move tree focus");
  });
  const stillSelected = await page.locator(".zip-row.is-selected").getAttribute("data-path");
  assert(stillSelected === "src/demo.ts", "file preview changed while focusing a folder: " + stillSelected);
});

await step("ZIP paper: text and image previews keep the tree chrome", async () => {
  await go("zip", "paper", "en");
  await page.locator('.zip-row[data-path="README.md"]').click();
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  const text = await page.locator(".zip-text").textContent();
  assert(text.includes("Lume review bundle"), "paper README text missing");
  await shot(page, { path: outDir + "/office-zip-paper-text.png" });
  await page.locator('.zip-row[data-path="assets"]').click();
  await page.locator('.zip-row[data-path="assets/cover.png"]').waitFor({ timeout: 4000 });
  await page.locator('.zip-row[data-path="assets/cover.png"]').click();
  await page.locator(".zip-image").waitFor({ state: "visible" });
  await shot(page, { path: outDir + "/office-zip-paper-image.png" });
});

await step("ZIP encrypted: password-protected archive gets its own state", async () => {
  const bytes = await readFile("public/demo/bundle.zip");
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: markEncrypted(bytes) }),
  );
  await go("zip", "ink", "zh");
  const title = (await page.locator(".office-state__title").textContent()) ?? "";
  assert(title.includes("密码保护"), "encrypted title=" + title);
  assert((await page.locator(".office-state__actions button").count()) >= 1, "no external action on encrypted state");
  await shot(page, { path: outDir + "/office-zip-encrypted.png" });
  await page.unroute("**/demo/bundle.zip");
});

await step("ZIP error: corrupt archive shows error with retry", async () => {
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: Buffer.from("definitely not a zip") }),
  );
  await go("zip", "ink", "zh");
  const title = (await page.locator(".office-state__title").textContent()) ?? "";
  assert(title.includes("无法打开"), "error title=" + title);
  const actions = await page.locator(".office-state__actions button").count();
  assert(actions >= 2, "expected retry and open actions, got " + actions);
  await shot(page, { path: outDir + "/office-zip-error.png" });
  await page.unroute("**/demo/bundle.zip");
});

await step("no console errors during archive scenes", async () => {
  assert(errors.length === 0, "console errors: " + errors.slice(0, 3).join(" | "));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
if (results.some((entry) => !entry.ok) || errors.length > 0) harness.markFailed();
});

await harness.suite("xlsx", async () => {
const { baseUrl, frames, getBrowser, quiet, shot, until, gotoApp } = harness;
const { mkdir } = mod_node_fs_promises;
const { createRequire } = mod_node_module;
const process = mod_node_process.default;
// SheetJS is only used by the test to synthesise workbook fixtures.
const require = createRequire(import.meta.url);
const XLSX = require("xlsx");

const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";

const results = [];
const errors = [];
await mkdir(outDir, { recursive: true });

function buildLargeWorkbook() {
  const rows = Array.from({ length: 620 }, (_, row) =>
    Array.from({ length: 75 }, (_, column) =>
      row === 0 ? "Column " + (column + 1) : column === 0 ? "Row " + (row + 1) : row * column,
    ),
  );
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Big");
  XLSX.utils.book_append_sheet(workbook, {}, "Empty");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

// Formula written without a cached result: the viewer must show the formula text,
// never a computed number, because a reader must not imply recalculation.
function buildFormulaOnlyWorkbook() {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Label", "Value"],
    ["No cached result", ""],
  ]);
  sheet.B2 = { t: "n", f: "1+1" };
  sheet["!ref"] = "A1:B2";
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Formulas");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

const corruptWorkbook = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from("garbage data, not a zip")]);
const largeWorkbook = buildLargeWorkbook();

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();

let demoRequests = 0;
page.on("request", (request) => {
  if (request.url().includes("/demo/")) demoRequests += 1;
});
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

async function openScene(scene, theme, lang, viewport) {
  await gotoApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang);
  await quiet(page);
  await page.locator(".xlsx-grid").first().waitFor({ timeout: 20000 });
  await quiet(page, { idleMs: 150 });
}

// Sheet switches render the new grid in the same commit as the active tab.
async function waitSheet(name, target = page) {
  await target.locator(".xlsx-tab.is-active, .xlsx-tab[aria-selected='true']", { hasText: name }).first().waitFor({ timeout: 6000 }).catch(() => {});
  await quiet(target, { idleMs: 120 });
}

async function sheetState() {
  return page.evaluate(() => {
    const stage = document.querySelector('.xlsx-stage');
    const firstDataRow = document.querySelectorAll('.xlsx-grid tbody tr')[0];
    const numeric = document.querySelector('.xlsx-cell.is-number');
    const text = [...document.querySelectorAll('.xlsx-cell.is-text')].find((cell) => cell.textContent.trim().length > 0);
    return {
      tabs: [...document.querySelectorAll('.xlsx-tab')].map((tab) => ({ name: tab.textContent.trim(), selected: tab.getAttribute('aria-selected') })),
      activeTab: document.querySelector('.xlsx-tab.is-active')?.textContent?.trim() ?? null,
      cols: [...document.querySelectorAll('.xlsx-colhead')].map((cell) => cell.textContent.trim()),
      rows: document.querySelectorAll('.xlsx-rowhead').length,
      cells: document.querySelectorAll('.xlsx-cell').length,
      firstRow: firstDataRow ? firstDataRow.innerText.replace(/\n/g, ' | ') : null,
      meta: document.querySelector('.xlsx-sheetbar__meta')?.textContent?.trim() ?? null,
      readOnly: document.querySelector('.xlsx-sheetbar__readonly')?.textContent?.trim() ?? null,
      toolbar: document.querySelector('.xlsx-toolbar')?.innerText?.trim() ?? null,
      notice: document.querySelector('.xlsx-notice')?.textContent?.trim() ?? null,
      empty: document.querySelector('.office-state')?.innerText?.trim() ?? null,
      formulas: [...document.querySelectorAll('.xlsx-cell.is-unresolved')].map((cell) => cell.textContent),
      formulaTitle: document.querySelector('.xlsx-cell.is-unresolved')?.title ?? null,
      numericAlign: numeric ? getComputedStyle(numeric).textAlign : null,
      textAlign: text ? getComputedStyle(text).textAlign : null,
      scrollTop: stage ? stage.scrollTop : 0,
      scrollLeft: stage ? stage.scrollLeft : 0,
      documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

async function openWithWorkbook(body) {
  const custom = await context.newPage();
  custom.on("pageerror", (error) => errors.push("pageerror(fixture): " + error));
  custom.on("console", (message) => {
    if (message.type() === "error") errors.push("console(fixture): " + message.text());
  });
  await custom.route("**/demo/budget.xlsx", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      body,
    }),
  );
  await gotoApp(custom, base + "/?scene=xlsx&theme=ink&lang=zh");
  await quiet(custom);
  return custom;
}

await openScene("xlsx", "ink", "zh");

await step("xlsx renders sheet tabs, sticky headers and workbook meta", async () => {
  const state = await sheetState();
  if (state.tabs.length !== 3) throw new Error("tabs=" + JSON.stringify(state.tabs));
  if (state.tabs.map((tab) => tab.name).join("|") !== "Overview|Budget detail|Notes") {
    throw new Error("tab names=" + JSON.stringify(state.tabs));
  }
  if (state.activeTab !== "Overview") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "ABCDEF") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 11) throw new Error("rows=" + state.rows);
  if (!state.toolbar || !state.toolbar.includes("3 个工作表")) throw new Error("toolbar=" + state.toolbar);
  if (!state.meta || !state.meta.includes("11 行 × 6 列")) throw new Error("meta=" + state.meta);
  if (!state.readOnly || !state.readOnly.includes("只读")) throw new Error("readonly=" + state.readOnly);
});

await step("xlsx shows cached formula values, aligned numbers and formulas", async () => {
  const state = await sheetState();
  if (!state.firstRow || !state.firstRow.includes("Lume — review budget")) throw new Error("first row=" + state.firstRow);
  if (state.numericAlign !== "right") throw new Error("numeric align=" + state.numericAlign);
  if (state.textAlign !== "left") throw new Error("text align=" + state.textAlign);
  const gridText = await page.locator(".xlsx-grid").innerText();
  if (!gridText.includes("78,120")) throw new Error("cached total tokens missing");
  if (!gridText.includes("$0.25")) throw new Error("cached cost missing");
  if (!gridText.includes("240,510")) throw new Error("cached grand total missing");
  // Values are preferred: no formula text should be rendered for resolved cells.
  if (state.formulas.length !== 0) throw new Error("unresolved formula cells=" + JSON.stringify(state.formulas.slice(0, 3)));
  const formulaTitles = await page.evaluate(
    () => [...document.querySelectorAll(".xlsx-cell[title]")].filter((cell) => cell.title.includes("公式")).length,
  );
  if (formulaTitles < 4) throw new Error("formula tooltips=" + formulaTitles);
});

await step("xlsx sheet switching updates grid and reads currency formats", async () => {
  const fetchesBefore = demoRequests;
  await page.locator('.xlsx-tab', { hasText: "Budget detail" }).click();
  await waitSheet("Budget detail");
  let state = await sheetState();
  if (state.activeTab !== "Budget detail") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "ABCDE") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 8) throw new Error("rows=" + state.rows);
  if (!state.meta || !state.meta.includes("8 行 × 5 列")) throw new Error("meta=" + state.meta);
  const currency = await page.locator('.xlsx-cell', { hasText: "$2,035" }).count();
  if (currency === 0) throw new Error("formatted currency missing");
  await page.locator('.xlsx-tab', { hasText: "Notes" }).click();
  await waitSheet("Notes");
  state = await sheetState();
  if (state.activeTab !== "Notes") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "A") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 5) throw new Error("rows=" + state.rows);
  const notesText = await page.locator('.xlsx-grid').innerText();
  if (!notesText.includes("read-only")) throw new Error("notes text missing");
  if (demoRequests !== fetchesBefore) throw new Error("workbook reloaded while switching sheets");
});

await step("xlsx sheet tabs support arrow-key navigation", async () => {
  await page.locator('.xlsx-tab', { hasText: "Notes" }).focus();
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    const state = await sheetState();
    if (state.activeTab !== "Budget detail") throw new Error("active tab after ArrowLeft=" + state.activeTab);
  });
  await page.keyboard.press("Home");
  await until(async () => {
    const home = await sheetState();
    if (home.activeTab !== "Overview") throw new Error("active tab after Home=" + home.activeTab);
  });
});

await step("xlsx back on the first sheet shows its headers and first row from the top", async () => {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await quiet(page, { idleMs: 120 });
  const state = await sheetState();
  if (state.activeTab !== "Overview") throw new Error("active tab=" + state.activeTab);
  if (state.cols.join("") !== "ABCDEF") throw new Error("columns=" + state.cols.join(""));
  if (state.rows !== 11) throw new Error("rows=" + state.rows);
  if (!state.firstRow || !state.firstRow.includes("Lume — review budget")) throw new Error("first row=" + state.firstRow);
  if (state.scrollTop !== 0 || state.scrollLeft !== 0) throw new Error("stage scrolled: " + state.scrollTop + "," + state.scrollLeft);
  await shot(page, { path: outDir + "/xlsx-ink-2x.png" });
});

await step("xlsx survives the 980px minimum window", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await until(async () => {
    const state = await sheetState();
    if (state.documentOverflow > 2) throw new Error("horizontal overflow " + state.documentOverflow);
  });
  await page.locator('.xlsx-tab', { hasText: "Overview" }).waitFor({ timeout: 3000 });
  await page.setViewportSize({ width: 1440, height: 900 });
});

await step("xlsx paper theme and english copy", async () => {
  await openScene("xlsx", "paper", "en");
  await page.locator('.xlsx-tab', { hasText: "Budget detail" }).click();
  await waitSheet("Budget detail");
  const state = await sheetState();
  if (!state.meta || !state.meta.includes("rows")) throw new Error("meta=" + state.meta);
  if (!state.readOnly || !state.readOnly.toLowerCase().includes("read-only")) throw new Error("readonly=" + state.readOnly);
  await shot(page, { path: outDir + "/xlsx-paper-en-2x.png" });
});

// Large sheet: rows/columns are capped with a notice and headers stay sticky.
const largePage = await openWithWorkbook(largeWorkbook);

await step("xlsx caps rows and columns and explains the truncation", async () => {
  await largePage.locator('.xlsx-grid').first().waitFor({ timeout: 20000 });
  await quiet(largePage, { idleMs: 150 });
  const state = await largePage.evaluate(() => ({
    rows: document.querySelectorAll('.xlsx-rowhead').length,
    cols: document.querySelectorAll('.xlsx-colhead').length,
    lastCol: [...document.querySelectorAll('.xlsx-colhead')].at(-1)?.textContent,
    notice: document.querySelector('.xlsx-notice')?.textContent?.trim(),
    meta: document.querySelector('.xlsx-sheetbar__meta')?.textContent?.trim(),
  }));
  if (state.rows !== 400) throw new Error("rows=" + state.rows);
  if (state.cols !== 60) throw new Error("cols=" + state.cols);
  if (state.lastCol !== "BH") throw new Error("last col=" + state.lastCol);
  if (!state.notice || !state.notice.includes("仅显示前 400 行")) throw new Error("notice=" + state.notice);
  if (!state.meta || !state.meta.includes("620 行 × 75 列")) throw new Error("meta=" + state.meta);
});

await step("xlsx headers stay sticky while scrolling both axes", async () => {
  await largePage.evaluate(() => {
    const stage = document.querySelector('.xlsx-stage');
    stage.scrollTop = 420;
    stage.scrollLeft = 520;
  });
  await frames(largePage);
  const sticky = await largePage.evaluate(() => {
    const stage = document.querySelector('.xlsx-stage');
    const stageBox = stage.getBoundingClientRect();
    const head = document.querySelector('.xlsx-colhead').getBoundingClientRect();
    const rowHead = document.querySelector('.xlsx-rowhead').getBoundingClientRect();
    return {
      scrollTop: stage.scrollTop,
      scrollLeft: stage.scrollLeft,
      headOffset: Math.round(head.top - stageBox.top),
      rowHeadOffset: Math.round(rowHead.left - stageBox.left),
    };
  });
  if (sticky.scrollTop < 100 || sticky.scrollLeft < 100) throw new Error("did not scroll: " + JSON.stringify(sticky));
  if (Math.abs(sticky.headOffset) > 1) throw new Error("column header not sticky: " + sticky.headOffset);
  if (Math.abs(sticky.rowHeadOffset) > 1) throw new Error("row header not sticky: " + sticky.rowHeadOffset);
  await shot(largePage, { path: outDir + "/xlsx-truncated-ink-2x.png" });
});

await step("xlsx falls back to formula text only when no cached value exists", async () => {
  const workbook = buildFormulaOnlyWorkbook();
  const fallback = await openWithWorkbook(workbook);
  await fallback.locator(".xlsx-grid").first().waitFor({ timeout: 20000 });
  await quiet(fallback, { idleMs: 150 });
  const state = await fallback.evaluate(() => ({
    unresolved: [...document.querySelectorAll(".xlsx-cell.is-unresolved")].map((cell) => cell.textContent),
    text: document.querySelector(".xlsx-grid")?.innerText ?? "",
  }));
  if (!state.unresolved.includes("=1+1")) throw new Error("fallback formula=" + JSON.stringify(state.unresolved));
  if (state.text.includes("\n2\n") || /(^|\n)2(\n|$)/.test(state.text)) throw new Error("viewer implied a recalculated value");
  await shot(fallback, { path: outDir + "/xlsx-formula-fallback-ink-2x.png" });
  await fallback.close();
});

await step("xlsx empty sheet shows the empty state", async () => {
  await largePage.locator('.xlsx-tab', { hasText: "Empty" }).click();
  await largePage.locator(".office-state").first().waitFor({ timeout: 6000 }).catch(() => {});
  await quiet(largePage, { idleMs: 120 });
  const state = await largePage.evaluate(() => ({
    empty: document.querySelector('.office-state')?.innerText?.trim() ?? null,
    grid: Boolean(document.querySelector('.xlsx-grid')),
  }));
  if (state.grid) throw new Error("empty sheet still renders a grid");
  if (!state.empty || !state.empty.includes("这个工作表是空的")) throw new Error("empty state=" + state.empty);
  await largePage.close();
});

await step("xlsx corrupt file shows the parse error state", async () => {
  const broken = await openWithWorkbook(corruptWorkbook);
  await broken.locator('[role=alert]').waitFor({ timeout: 15000 });
  const state = await broken.evaluate(() => ({
    title: document.querySelector('.office-state__title')?.textContent?.trim() ?? null,
    detail: document.querySelector('.office-state__detail')?.textContent?.trim() ?? null,
    actions: [...document.querySelectorAll('.office-state__actions button')].map((button) => button.textContent.trim()),
  }));
  if (!state.title || !state.title.includes("无法解析这个工作簿")) throw new Error("title=" + state.title);
  if (!state.detail) throw new Error("missing error detail");
  if (state.actions.length < 2) throw new Error("actions=" + JSON.stringify(state.actions));
  await shot(broken, { path: outDir + "/xlsx-error-ink-2x.png" });
  await broken.close();
});

await browser.close();

const failed = results.filter((item) => !item.ok);
if (errors.length) {
  console.log("\nconsole output:");
  for (const error of errors.slice(0, 12)) console.log("  " + error);
}
console.log("\n" + results.length + " checks, " + failed.length + " failed, " + errors.length + " console errors");
if (failed.length || errors.length) harness.markFailed();
});

await harness.suite("zip-tree", async () => {
const { animationsDone, baseUrl, frames, getBrowser, quiet, shot, until, gotoApp } = harness;
const JSZip = mod_jszip.default;
const process = mod_node_process.default;
const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const errors = [];
let activeStep = "boot";

const browser = await getBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") {
    const location = message.location();
    errors.push("[" + activeStep + "] " + message.text() + (location.url ? " @ " + location.url : ""));
  }
});
page.on("requestfailed", (request) => {
  // Leaving a scene cancels its lazy modules that are still loading (vite
  // serves each source file as its own script); that abort is not an app error.
  // Chromium reports it as net::ERR_ABORTED, WebKit as "cancelled".
  if (request.resourceType() === "script" && ["net::ERR_ABORTED", "cancelled"].includes(request.failure()?.errorText)) return;
  errors.push("[" + activeStep + "] requestfailed: " + request.url() + " " + (request.failure()?.errorText ?? "unknown"));
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function step(name, fn) {
  activeStep = name;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}

// Waits for the scene's viewer to report content (or a state card), then
// for rendering and entrance transitions to settle.
async function go(scene, theme, lang) {
  await gotoApp(page, base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang);
  const ready = scene === "pptx" ? ".pptx-counter" : ".zip-row, .office-state__title";
  await page.locator(ready).first().waitFor({ timeout: 20000 }).catch(() => {});
  await quiet(page, { idleMs: 200 });
  await animationsDone(page);
}

const row = (path) => page.locator('.zip-row[data-path="' + path + '"]');
const root = () => page.locator(".zip-list__scroll");

async function rows() {
  return page.evaluate(() =>
    [...document.querySelectorAll(".zip-row")].map((node) => ({
      path: node.getAttribute("data-path"),
      dir: node.getAttribute("data-dir") === "true",
      expanded: node.getAttribute("aria-expanded"),
      selected: node.getAttribute("aria-selected") === "true",
      level: node.getAttribute("aria-level"),
      depth: node.getAttribute("data-depth"),
      chevronOpen: !!node.querySelector(".zip-chevron.is-open"),
      name: node.querySelector(".zip-row__name")?.textContent ?? "",
      count: node.querySelector(".zip-row__count")?.textContent ?? null,
      size: node.querySelector(".zip-row__size")?.textContent ?? null,
      date: node.querySelector(".zip-row__date")?.textContent ?? null,
      paddingLeft: getComputedStyle(node).paddingLeft,
    })),
  );
}

async function footerText() {
  return (await page.locator(".zip-list__foot").textContent()) ?? "";
}

async function toolbarMeta() {
  return (await page.locator(".office-toolbar__meta").textContent()) ?? "";
}

async function expand(path) {
  const target = row(path);
  await target.waitFor({ state: "visible" });
  if ((await target.getAttribute("aria-expanded")) === "true") return;
  await target.click();
  await until(async () => assert((await target.getAttribute("aria-expanded")) === "true", path + " did not expand")).catch(() => {});
  await frames(page);
}

async function collapse(path) {
  const target = row(path);
  await target.waitFor({ state: "visible" });
  if ((await target.getAttribute("aria-expanded")) !== "true") return;
  await target.click();
  await until(async () => assert((await target.getAttribute("aria-expanded")) !== "true", path + " did not collapse")).catch(() => {});
  await frames(page);
}

await step("ink 1440: root-level entries only, folders collapsed, archive header and summary", async () => {
  await go("zip", "ink", "zh");
  const list = await rows();
  assert(list.length === 5, "root rows=" + list.length + " :: " + list.map((entry) => entry.path).join(","));
  assert(
    list.map((entry) => entry.path).join(",") === "assets,data,docs,src,README.md",
    "root order=" + list.map((entry) => entry.path).join(","),
  );
  for (const folder of list.filter((entry) => entry.dir)) {
    assert(folder.expanded === "false", folder.path + " aria-expanded=" + folder.expanded);
    assert(folder.chevronOpen === false, folder.path + " chevron open");
    assert(folder.count && /^\d+$/.test(folder.count), folder.path + " count=" + folder.count);
    assert(folder.level === "1", folder.path + " level=" + folder.level);
  }
  const docs = list.find((entry) => entry.path === "docs");
  assert(docs && docs.count === "6", "docs count=" + docs?.count);
  const scroller = await page.locator(".zip-list__scroll").getAttribute("role");
  assert(scroller === "tree", "tree role=" + scroller);
  assert((await page.locator('.zip-list__scroll [role="treeitem"]').count()) === 5, "treeitem count");
  const meta = await toolbarMeta();
  assert(meta.includes("9") && meta.includes("10"), "toolbar meta=" + meta);
  assert(/KB|B/.test(meta), "toolbar size missing=" + meta);
  const footer = await footerText();
  assert(footer.includes("9") && footer.includes("10"), "footer=" + footer);
  assert(footer.includes("180"), "footer total size=" + footer);
  assert(footer.includes("0 个"), "footer expanded count=" + footer);
  assert((await row("docs/notes.md").count()) === 0, "nested file rendered while collapsed");
  const selected = await page.locator(".zip-row.is-selected").getAttribute("data-path");
  assert(selected === "README.md", "default selection=" + selected);
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  assert((await page.locator(".zip-text").textContent()).includes("Lume review bundle"), "default preview");
  const readme = list.find((entry) => entry.path === "README.md");
  assert(readme?.size && /B/.test(readme.size), "file size=" + readme?.size);
  assert(readme?.date && readme.date.length > 0, "file modified time missing");
  await shot(page, { path: outDir + "/zip-tree-ink-1440.png" });
});

await step("ink 1440: expand nested folders, counts, indentation and chevron rotation", async () => {
  await expand("docs");
  let list = await rows();
  const docs = list.find((entry) => entry.path === "docs");
  assert(docs?.expanded === "true", "docs not expanded");
  assert(docs?.chevronOpen === true, "docs chevron did not rotate");
  const chevronTransform = await page
    .locator('.zip-row[data-path="docs"] .zip-chevron')
    .evaluate((node) => getComputedStyle(node).transform);
  assert(chevronTransform !== "none", "chevron transform=" + chevronTransform);
  assert(list.some((entry) => entry.path === "docs/notes.md"), "notes row missing");
  assert(list.some((entry) => entry.path === "docs/empty-folder"), "explicit empty folder missing");
  assert(list.some((entry) => entry.path === "docs/guide"), "guide row missing");
  assert((await page.locator('.zip-row[data-path="docs"]').count()) === 1, "duplicate docs folder row");
  const guide = list.find((entry) => entry.path === "docs/guide");
  assert(guide?.count === "3", "guide count=" + guide?.count);

  await expand("docs/guide");
  await expand("docs/guide/shortcuts");
  list = await rows();
  const keyboard = list.find((entry) => entry.path === "docs/guide/keyboard.md");
  const cheatsheet = list.find((entry) => entry.path === "docs/guide/shortcuts/cheatsheet.md");
  assert(keyboard?.level === "3", "keyboard level=" + keyboard?.level);
  assert(cheatsheet?.level === "4", "cheatsheet level=" + cheatsheet?.level);
  assert(
    Number.parseFloat(cheatsheet.paddingLeft) > Number.parseFloat(keyboard.paddingLeft),
    "nested indentation " + keyboard.paddingLeft + " vs " + cheatsheet.paddingLeft,
  );
  assert((await footerText()).includes("3 个"), "expanded summary after 3 folders");

  await expand("src");
  await expand("src/components");
  await expand("src/components/icons");
  list = await rows();
  assert(list.some((entry) => entry.path === "src/components/icons/moon.tsx"), "deep src file missing");
  const folderCount = list.filter((entry) => entry.dir && entry.expanded === "true").length;
  assert(folderCount === 6, "expanded folders=" + folderCount);
  await shot(page, { path: outDir + "/zip-tree-ink-1440-expanded.png" });
});

await step("ink 1440: collapse hides descendants and keeps chevron state in sync", async () => {
  await collapse("docs/guide");
  assert((await row("docs/guide/keyboard.md").count()) === 0, "keyboard row still visible after collapse");
  assert((await row("docs/guide/shortcuts").count()) === 0, "shortcuts row still visible after collapse");
  assert((await row("docs/guide").getAttribute("aria-expanded")) === "false", "guide still expanded");
  assert((await page.locator('.zip-row[data-path="docs/guide"] .zip-chevron.is-open').count()) === 0, "guide chevron still open");
  await collapse("docs");
  const list = await rows();
  assert(!list.some((entry) => entry.path === "docs/notes.md"), "docs child row remains after collapse");
  assert(!list.some((entry) => entry.path === "docs/empty-folder"), "empty folder remains after collapse");
  assert((await footerText()).includes("3 个"), "expanded summary should drop to 3");
});

await step("ink 1440: keyboard expand/collapse and roving focus", async () => {
  await root().focus();
  await page.keyboard.press("Home");
  await until(async () => {
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets", "Home focus");
  });
  await page.keyboard.press("ArrowRight");
  await until(async () => {
    assert((await row("assets").getAttribute("aria-expanded")) === "true", "ArrowRight did not expand assets");
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets", "focus jumped on expand");
  });
  await page.keyboard.press("ArrowRight");
  await until(async () => assert(
    (await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets/raw",
    "ArrowRight did not move into first child",
  ));
  assert(
    (await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets/raw",
    "ArrowRight did not move into first child",
  );
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "assets", "ArrowLeft did not focus the parent");
  });
  await page.keyboard.press("ArrowLeft");
  await until(async () => {
    assert((await row("assets").getAttribute("aria-expanded")) === "false", "ArrowLeft did not collapse assets");
  });
  await page.keyboard.press("ArrowDown");
  await until(async () => {
    assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "data", "ArrowDown focus");
  });
  await page.keyboard.press("Enter");
  await until(async () => {
    assert((await row("data").getAttribute("aria-expanded")) === "true", "Enter did not expand data");
    assert((await row("data/checklist.csv").count()) === 1, "data child missing");
  });
  await page.keyboard.press(" ");
  await until(async () => {
    assert((await row("data").getAttribute("aria-expanded")) === "false", "Space did not collapse data");
  });
  await page.keyboard.press("End");
  await until(async () => assert((await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "README.md", "End focus"));
  assert(
    (await page.locator(".zip-row.is-focused").getAttribute("data-path")) === "README.md",
    "End focus",
  );
});

await step("ink 1440: expansion is remembered while previewing files and filtering", async () => {
  await expand("docs");
  await page.locator('.zip-row[data-path="README.md"]').click();
  await page.locator(".zip-text").waitFor({ timeout: 4000 });
  assert((await row("docs").getAttribute("aria-expanded")) === "true", "expansion reset after selecting a file");
  const filter = page.locator(".zip-list input");
  await filter.fill("notes");
  await until(async () => assert((await rows()).length === 1, "filter not applied"));
  let list = await rows();
  assert(list.length === 1, "filtered rows=" + list.length);
  assert(list[0].path === "docs/notes.md", "filtered path=" + list[0].path);
  assert(list[0].depth === "0", "filtered depth=" + list[0].depth);
  await page.locator('.zip-row[data-path="docs/notes.md"]').click();
  await page.waitForFunction(
    () => (document.querySelector(".zip-text")?.textContent ?? "").includes("Review notes"),
    null,
    { timeout: 5000 },
  );
  await filter.fill("");
  await until(async () => {
    assert((await row("docs").getAttribute("aria-expanded")) === "true", "expansion reset after clearing filter");
    assert((await row("docs/notes.md").count()) === 1, "notes row missing after filter clear");
  });
});

await step("ink 1440: file preview still works for text and image entries", async () => {
  await expand("assets");
  await page.locator('.zip-row[data-path="assets/cover.png"]').click();
  await page.locator(".zip-image").waitFor({ state: "visible", timeout: 5000 });
  const blobUrl = await page.locator(".zip-image").getAttribute("src");
  assert(blobUrl && blobUrl.startsWith("blob:"), "image src=" + blobUrl);
  const selected = await page.locator(".zip-row.is-selected").getAttribute("data-path");
  assert(selected === "assets/cover.png", "image selection=" + selected);
  await shot(page, { path: outDir + "/zip-tree-ink-1440-image.png" });
});

await step("ink 1440: junk entries and duplicate folder entries are hidden", async () => {
  const allPaths = (await rows()).map((entry) => entry.path);
  assert(!allPaths.some((path) => path?.includes("__MACOSX")), "__MACOSX leaked: " + allPaths.join(","));
  assert(!allPaths.some((path) => path?.includes(".DS_Store")), ".DS_Store leaked");
  assert(!allPaths.some((path) => path?.includes("._")), "AppleDouble leaked");
  const meta = await toolbarMeta();
  assert(meta.includes("9") && meta.includes("10"), "junk entries inflated counts: " + meta);
});

await step("paper 1440: folder tree renders on the light theme", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await go("zip", "paper", "en");
  await expand("docs");
  await expand("docs/guide");
  await expand("src");
  const background = await page.evaluate(() => getComputedStyle(document.querySelector(".zip-root")).backgroundColor);
  const match = background.match(/\d+/g);
  const luminance = match
    ? 0.2126 * Number(match[0]) + 0.7152 * Number(match[1]) + 0.0722 * Number(match[2])
    : 0;
  assert(luminance > 200, "paper background=" + background);
  const meta = await toolbarMeta();
  assert(meta.includes("9") && meta.includes("10"), "paper meta=" + meta);
  assert((await row("docs/guide/keyboard.md").count()) === 1, "paper nested file missing");
  assert((await page.locator('.zip-list__scroll[role="tree"]').count()) === 1, "paper tree role missing");
  await shot(page, { path: outDir + "/zip-tree-paper-1440.png" });
});

await step("ink 980: tree keeps indentation, counts and no horizontal overflow", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await go("zip", "ink", "en");
  await expand("docs");
  await expand("docs/guide");
  await expand("docs/guide/shortcuts");
  await expand("src");
  const list = await rows();
  assert(list.some((entry) => entry.path === "docs/guide/shortcuts/cheatsheet.md"), "980 nested file missing");
  assert((await row("docs").getAttribute("aria-expanded")) === "true", "980 docs collapsed");
  const overflow = await page.evaluate(() => {
    const scroller = document.querySelector(".zip-list__scroll");
    const body = document.querySelector(".zip-body");
    return {
      scrollWidth: scroller?.scrollWidth ?? 0,
      clientWidth: scroller?.clientWidth ?? 0,
      bodyWidth: body?.scrollWidth ?? 0,
      viewport: window.innerWidth,
    };
  });
  assert(overflow.scrollWidth <= overflow.clientWidth + 2, "list horizontal overflow " + JSON.stringify(overflow));
  assert(overflow.bodyWidth <= overflow.viewport + 2, "body overflow " + JSON.stringify(overflow));
  const docs = (await rows()).find((entry) => entry.path === "docs");
  assert(docs?.count === "6", "980 docs count=" + docs?.count);
  await shot(page, { path: outDir + "/zip-tree-ink-980.png" });
});

await step("paper 980: light theme at the narrow breakpoint", async () => {
  await page.setViewportSize({ width: 980, height: 620 });
  await go("zip", "paper", "en");
  await expand("docs");
  await expand("docs/guide");
  const background = await page.evaluate(() => getComputedStyle(document.querySelector(".zip-root")).backgroundColor);
  const match = background.match(/\d+/g);
  const luminance = match
    ? 0.2126 * Number(match[0]) + 0.7152 * Number(match[1]) + 0.0722 * Number(match[2])
    : 0;
  assert(luminance > 200, "paper 980 background=" + background);
  assert((await row("docs/guide/keyboard.md").count()) === 1, "paper 980 nested file missing");
  await shot(page, { path: outDir + "/zip-tree-paper-980.png" });
});

await step("empty archive keeps its empty state", async () => {
  const empty = new JSZip();
  const bytes = await empty.generateAsync({ type: "nodebuffer" });
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: bytes }),
  );
  await go("zip", "ink", "zh");
  const title = (await page.locator(".office-state__title").textContent()) ?? "";
  assert(title.includes("空的"), "empty title=" + title);
  assert((await page.locator(".zip-row").count()) === 0, "rows on empty archive");
  await page.unroute("**/demo/bundle.zip");
});

await step("large archive: only expanded branches render and the row cap warns", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const large = new JSZip();
  large.file("README.md", "# Large archive\n");
  const deep = large.folder("deep");
  for (let index = 0; index < 2200; index += 1) {
    deep.file("file-" + String(index).padStart(4, "0") + ".txt", "row " + index + "\n");
  }
  const bytes = await large.generateAsync({ type: "nodebuffer" });
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: bytes }),
  );
  await go("zip", "ink", "en");
  assert((await page.locator(".zip-row").count()) === 2, "large root rows=" + (await page.locator(".zip-row").count()));
  await expand("deep");
  const count = await page.locator(".zip-row").count();
  assert(count === 1200, "visible row cap=" + count);
  const notice = (await page.locator(".zip-list__foot-notice").textContent()) ?? "";
  assert(notice.includes("1200") && notice.includes("2202"), "cap notice=" + notice);
  await shot(page, { path: outDir + "/zip-tree-large-ink-1440.png" });
  await collapse("deep");
  assert((await page.locator(".zip-row").count()) === 2, "large archive did not collapse back");
  await page.locator(".zip-list__tool", { hasText: "Expand all" }).click();
  await until(async () => {
    assert((await page.locator(".zip-row").count()) === 1200, "expand-all row cap=" + (await page.locator(".zip-row").count()));
  });
  const expandAllNotice = (await page.locator(".zip-list__foot-notice").textContent()) ?? "";
  assert(expandAllNotice.includes("1200") && expandAllNotice.includes("2202"), "expand-all cap notice=" + expandAllNotice);
  await page.locator(".zip-list__tool", { hasText: "Collapse all" }).click();
  await until(async () => {
    assert((await page.locator(".zip-row").count()) === 2, "collapse-all did not return to root");
  });
  await page.unroute("**/demo/bundle.zip");
});

await step("no console errors during the ZIP tree suite", async () => {
  assert(errors.length === 0, "console errors: " + errors.slice(0, 4).join(" | "));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
if (results.some((entry) => !entry.ok) || errors.length > 0) harness.markFailed();
});


await harness.suite("zip-preview", async () => {
const { animationsDone, baseUrl, clipboardPermissions, getBrowser, quiet, shot, until, gotoApp } = harness;
const JSZip = mod_jszip.default;
const process = mod_node_process.default;
const base = baseUrl;
const outDir = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const errors = [];
let activeStep = "boot";

const browser = await getBrowser();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
  permissions: clipboardPermissions,
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") {
    const location = message.location();
    errors.push("[" + activeStep + "] " + message.text() + (location.url ? " @ " + location.url : ""));
  }
});
page.on("requestfailed", (request) => {
  if (request.resourceType() === "script" && ["net::ERR_ABORTED", "cancelled"].includes(request.failure()?.errorText)) return;
  errors.push("[" + activeStep + "] requestfailed: " + request.url() + " " + (request.failure()?.errorText ?? "unknown"));
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function step(name, fn) {
  activeStep = name;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    results.push({ name, ok: false, error: String(error).split("\n")[0] });
    console.log("FAIL " + name + " :: " + String(error).split("\n")[0]);
  }
}

async function go(theme, lang) {
  await gotoApp(page, base + "/?scene=zip&theme=" + theme + "&lang=" + lang);
  await page.locator(".zip-row, .office-state__title").first().waitFor({ timeout: 20000 });
  await quiet(page, { idleMs: 200 });
  await animationsDone(page);
}

const row = (path) => page.locator('.zip-row[data-path="' + path + '"]');

async function selectFile(path) {
  const target = row(path);
  await target.waitFor({ state: "visible", timeout: 8000 });
  await target.click();
  await page.locator('.zip-row.is-selected[data-path="' + path + '"]').waitFor({ timeout: 5000 });
}

async function clipboardUntil(expected, label) {
  await until(async () => {
    const text = await page.evaluate(() => navigator.clipboard.readText());
    if (text !== expected) throw new Error(label + "=" + text);
  }, { timeout: 5000 });
}

async function toastUntil(text) {
  await until(async () => {
    const toast = (await page.locator(".zip-toast").count()) ? await page.locator(".zip-toast").textContent() : "";
    if (!toast || !toast.includes(text)) throw new Error("toast=" + toast);
  }, { timeout: 4000 });
}

// One fixture built with JSZip so the mock archive is independent of
// public/demo/bundle.zip (whose root order/counts other steps assert).
const yamlSource = "name: lume\nenabled: true\nitems:\n  - zip\n  - json\n";
const tsSource = 'export function hello(name: string): string {\n  const evil = "<img src=x onerror=window.__zipXss=1>";\n  return evil + name;\n}\n';
const jsonSource = '{\n  "name": "lume",\n  "version": 2,\n  "features": ["zip", "json-tree"],\n  "nested": { "enabled": true, "owner": null }\n}\n';
const jsoncSource = '{\n  // theme comment\n  "theme": "ink",\n  "tabs": [1, 2,],\n}\n';
const invalidJsonSource = '{\n  "name": "lume",\n  "items": [1, 2, }\n';
const mediumText = Array.from({ length: 9000 }, (_, index) => "line " + String(index).padStart(5, "0") + " — the archive preview keeps text up to two megabytes.").join("\n");
const largeText = "x".repeat(3 * 1024 * 1024);
const fixture = new JSZip();
fixture.file("a-intro.txt", "Lume ZIP preview fixture.\n");
fixture.file("blob.bin", new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
fixture.file("broken.json", invalidJsonSource);
fixture.file("config.yaml", yamlSource);
fixture.file("data.json", jsonSource);
fixture.file("demo.ts", tsSource);
fixture.file("large.txt", largeText);
fixture.file("medium.txt", mediumText, { compression: "STORE" });
fixture.file("settings.jsonc", jsoncSource);
fixture.file("nested/deep/two.txt", "nested two\n");
fixture.file("nested/one.txt", "nested one\n");
const fixtureBytes = await fixture.generateAsync({ type: "nodebuffer" });

async function withFixture(fn) {
  await page.route("**/demo/bundle.zip", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: fixtureBytes }),
  );
  try {
    await fn();
  } finally {
    await page.unroute("**/demo/bundle.zip");
  }
}

await step("zip preview: valid JSON opens as a scoped tree and toggles to raw", async () => {
  await withFixture(async () => {
    await go("ink", "zh");
    const rootRows = await page.locator(".zip-row").count();
    assert(rootRows === 10, "fixture root rows=" + rootRows);
    await selectFile("data.json");
    await page.locator(".code-json-tree").waitFor({ timeout: 8000 });
    await page.locator('[data-path="$.name"]').waitFor({ timeout: 5000 });
    assert((await page.locator(".zip-text").count()) === 0, "raw text still rendered behind tree");
    const layout = await page.evaluate(() => {
      const body = document.querySelector(".zip-preview__body");
      const tree = document.querySelector(".code-json-tree");
      const treeBody = document.querySelector(".code-json-tree__body");
      if (!body || !tree || !treeBody) return null;
      const bodyRect = body.getBoundingClientRect();
      const treeRect = tree.getBoundingClientRect();
      return {
        bodyClass: body.className,
        bodyOverflow: getComputedStyle(body).overflow,
        treePosition: getComputedStyle(tree).position,
        treeContains: treeRect.left >= bodyRect.left - 1 && treeRect.right <= bodyRect.right + 1 && treeRect.top >= bodyRect.top - 1 && treeRect.bottom <= bodyRect.bottom + 1,
        treeBodyOverflow: getComputedStyle(treeBody).overflowY,
        width: Math.round(treeRect.width),
        bodyWidth: Math.round(bodyRect.width),
      };
    });
    assert(layout, "tree layout missing");
    assert(layout.bodyClass.includes("zip-preview__body--tree"), "body class=" + layout.bodyClass);
    assert(layout.bodyOverflow === "hidden", "preview body overflow=" + layout.bodyOverflow);
    assert(layout.treePosition === "absolute", "tree position=" + layout.treePosition);
    assert(layout.treeContains, "tree escapes preview body: " + JSON.stringify(layout));
    assert(layout.treeBodyOverflow === "auto", "tree body overflow=" + layout.treeBodyOverflow);
    assert(Math.abs(layout.width - layout.bodyWidth) <= 2, "tree width mismatch=" + JSON.stringify(layout));
    const nameNode = (await page.locator('[data-path="$.name"]').textContent()) ?? "";
    assert(nameNode.includes("lume"), "json tree name=" + nameNode);
    assert((await page.locator(".zip-view-toggle__tree").getAttribute("aria-pressed")) === "true", "tree toggle not pressed");
    assert((await page.locator(".zip-view-toggle__raw").getAttribute("aria-pressed")) === "false", "raw toggle pressed in tree mode");
    await page.locator(".code-json-tree__search input").fill("json-tree");
    await page.locator('[data-path="$.features[1]"]').waitFor({ timeout: 5000 });
    assert((await page.locator('[data-path="$.name"]').count()) === 0, "search did not filter rows");
    await page.locator(".code-json-tree__search input").fill("");
    await page.locator('[data-path="$.name"]').waitFor({ timeout: 5000 });
    await page.evaluate(() => navigator.clipboard.writeText("e2e-zip-json-sentinel"));
    const featureRow = page.locator('[data-path="$.features[1]"]');
    await featureRow.hover();
    await featureRow.locator('button[aria-label="复制路径"]').click();
    await clipboardUntil("$.features[1]", "copied tree path");
    await toastUntil("已复制路径");
    await page.locator(".zip-view-toggle__raw").click();
    await page.locator(".zip-text").waitFor({ timeout: 6000 });
    await page.locator('[data-path="$.name"]').waitFor({ state: "detached", timeout: 5000 });
    const raw = (await page.locator(".zip-text").textContent()) ?? "";
    assert(raw.includes('"name": "lume"'), "raw JSON missing: " + raw.slice(0, 80));
    assert((await page.locator(".zip-view-toggle__raw").getAttribute("aria-pressed")) === "true", "raw toggle not pressed");
    await page.locator(".zip-view-toggle__tree").click();
    await page.locator(".code-json-tree").waitFor({ timeout: 6000 });
    await page.locator('[data-path="$.name"]').waitFor({ timeout: 5000 });
    await shot(page, { path: outDir + "/zip-preview-json-tree.png" });
    await selectFile("settings.jsonc");
    await page.locator('[data-path="$.theme"]').waitFor({ timeout: 6000 });
    assert(((await page.locator('[data-path="$.theme"]').textContent()) ?? "").includes("ink"), "jsonc tree value missing");
    await page.locator(".zip-view-toggle__raw").click();
    await page.locator(".zip-text").waitFor({ timeout: 6000 });
    assert(((await page.locator(".zip-text").textContent()) ?? "").includes("// theme comment"), "jsonc raw comment missing");
  });
});

await step("zip preview: invalid JSON falls back to raw text with a hint", async () => {
  await withFixture(async () => {
    await go("ink", "zh");
    await selectFile("broken.json");
    await page.locator(".zip-json-hint").waitFor({ timeout: 6000 });
    await page.locator(".zip-text").waitFor({ timeout: 6000 });
    assert((await page.locator(".code-json-tree").count()) === 0, "invalid JSON rendered a tree");
    const hint = (await page.locator(".zip-json-hint").textContent()) ?? "";
    assert(hint.includes("JSON 无效") && /第 \d+ 行第 \d+ 列/.test(hint) && hint.includes("已显示原文"), "hint=" + hint);
    assert(((await page.locator(".zip-text").textContent()) ?? "").includes('"items": [1, 2, }'), "raw invalid JSON missing");
    assert((await page.locator(".zip-view-toggle__raw").getAttribute("aria-pressed")) === "true", "invalid JSON raw toggle not active");
    assert(await page.locator(".zip-view-toggle__tree").isDisabled(), "invalid JSON tree toggle should be disabled");
  });
});

await step("zip preview: YAML and TypeScript highlight on demand and escape markup", async () => {
  await withFixture(async () => {
    await go("ink", "zh");
    await selectFile("config.yaml");
    const yamlPre = page.locator('.zip-text[data-language="yaml"][data-highlighted="true"]');
    await yamlPre.waitFor({ timeout: 8000 });
    assert((await yamlPre.locator(".hljs-attr").count()) > 0, "YAML keys were not highlighted");
    assert((await yamlPre.locator(".hljs-string, .hljs-literal").count()) > 0, "YAML values were not highlighted");
    assert(((await yamlPre.textContent()) ?? "") === yamlSource, "YAML highlighted text changed");
    await shot(page, { path: outDir + "/zip-preview-yaml-highlight.png" });
    await selectFile("demo.ts");
    const tsPre = page.locator('.zip-text[data-language="ts"][data-highlighted="true"]');
    await tsPre.waitFor({ timeout: 8000 });
    assert((await tsPre.locator(".hljs-keyword").count()) > 0, "TS keywords were not highlighted");
    const tsText = (await tsPre.textContent()) ?? "";
    assert(tsText.includes('<img src=x onerror=window.__zipXss=1>'), "escaped markup text missing");
    assert((await page.locator(".zip-text img").count()) === 0, "highlighted markup injected an img");
    assert((await page.locator(".zip-text script").count()) === 0, "highlighted markup injected a script");
    assert((await page.evaluate(() => window.__zipXss)) === undefined, "highlighted markup executed");
    await selectFile("a-intro.txt");
    await page.locator('.zip-text[data-highlighted="false"]').waitFor({ timeout: 5000 });
    assert((await page.locator(".zip-text .hljs").count()) === 0, "plain text was highlighted");
  });
});

await step("zip preview: 2 MB text cap previews mid-size files and explains oversized ones", async () => {
  await withFixture(async () => {
    await go("ink", "zh");
    assert(mediumText.length > 512 * 1024 && mediumText.length < 2 * 1024 * 1024, "medium fixture size=" + mediumText.length);
    await selectFile("medium.txt");
    await until(async () => {
      const length = await page.evaluate(() => document.querySelector(".zip-text")?.textContent?.length ?? 0);
      if (length !== mediumText.length) throw new Error("medium text length=" + length);
    }, { timeout: 8000 });
    const medium = await page.evaluate(() => {
      const pre = document.querySelector(".zip-text");
      return pre ? { length: pre.textContent?.length ?? 0, tail: (pre.textContent ?? "").slice(-80), highlighted: pre.getAttribute("data-highlighted") } : null;
    });
    assert(medium && medium.length === mediumText.length, "medium text truncated: " + JSON.stringify(medium));
    assert(medium.tail.includes("line 08999"), "medium tail missing: " + medium.tail);
    assert(medium.highlighted === "false", "plain .txt should not be highlighted");
    assert((await page.locator(".zip-meta-card").count()) === 0, "medium text showed a size card");
    await selectFile("large.txt");
    await until(async () => {
      const value = (await page.locator(".zip-meta-card__title").textContent().catch(() => "")) ?? "";
      if (!value.includes("文件过大")) throw new Error("size card title=" + value);
    }, { timeout: 6000 });
    assert((await page.locator(".zip-text").count()) === 0, "oversized text still rendered");
    const title = (await page.locator(".zip-meta-card__title").textContent()) ?? "";
    const note = (await page.locator(".zip-meta-card__note").textContent()) ?? "";
    assert(title.includes("文件过大"), "size card title=" + title);
    assert(!title.includes("暂不支持"), "size card used the type wording: " + title);
    assert(note.includes("3 MB") && note.includes("2 MB"), "size note=" + note);
    await shot(page, { path: outDir + "/zip-preview-large-text.png" });
    await selectFile("blob.bin");
    await until(async () => {
      const value = (await page.locator(".zip-meta-card__title").textContent().catch(() => "")) ?? "";
      if (!value.includes("二进制条目")) throw new Error("binary title=" + value);
    }, { timeout: 6000 });
    const binaryTitle = (await page.locator(".zip-meta-card__title").textContent()) ?? "";
    const binaryNote = (await page.locator(".zip-meta-card__note").textContent()) ?? "";
    assert(binaryTitle.includes("二进制条目") && binaryNote.includes("二进制条目无法预览"), "binary card=" + binaryTitle + " / " + binaryNote);
    assert(!binaryTitle.includes("文件过大"), "binary card used the size wording");
  });
});

await step("zip preview: copy path and copy content buttons give clipboard and toast feedback", async () => {
  await withFixture(async () => {
    await go("ink", "zh");
    await selectFile("config.yaml");
    await page.locator('.zip-text[data-highlighted="true"]').waitFor({ timeout: 8000 });
    const copyPath = page.locator(".zip-copy-path");
    const copyContent = page.locator(".zip-copy-content");
    await copyPath.waitFor({ timeout: 5000 });
    await copyContent.waitFor({ timeout: 5000 });
    assert((await copyPath.getAttribute("aria-label")) === "复制条目路径", "copy path label=" + (await copyPath.getAttribute("aria-label")));
    assert((await copyContent.getAttribute("aria-label")) === "复制内容", "copy content label=" + (await copyContent.getAttribute("aria-label")));
    await page.evaluate(() => navigator.clipboard.writeText("e2e-zip-copy-path-sentinel"));
    await copyPath.click();
    await toastUntil("已复制条目路径");
    await clipboardUntil("config.yaml", "copied entry path");
    await page.evaluate(() => navigator.clipboard.writeText("e2e-zip-copy-content-sentinel"));
    await copyContent.click();
    await toastUntil("已复制内容");
    await clipboardUntil(yamlSource, "copied content");
    await selectFile("large.txt");
    await until(async () => {
      const value = (await page.locator(".zip-meta-card__title").textContent().catch(() => "")) ?? "";
      if (!value.includes("文件过大")) throw new Error("large preview card=" + value);
    }, { timeout: 6000 });
    assert((await page.locator(".zip-copy-content").count()) === 0, "copy content offered for an oversized non-text entry");
    await page.evaluate(() => navigator.clipboard.writeText("e2e-zip-copy-path-sentinel-2"));
    await page.locator(".zip-copy-path").click();
    await toastUntil("已复制条目路径");
    await clipboardUntil("large.txt", "copied oversized entry path");
  });
});

await step("zip preview: expand all and collapse all keep nested rows and footer in sync", async () => {
  await withFixture(async () => {
    await go("ink", "zh");
    assert((await page.locator(".zip-row").count()) === 10, "collapsed root rows=" + (await page.locator(".zip-row").count()));
    await page.locator(".zip-list__tool", { hasText: "全部展开" }).click();
    await until(async () => {
      assert((await page.locator(".zip-row").count()) === 13, "expanded rows=" + (await page.locator(".zip-row").count()));
    });
    assert((await row("nested/deep/two.txt").count()) === 1, "nested file missing after expand all");
    const expandedFooter = (await page.locator(".zip-list__foot").textContent()) ?? "";
    assert(expandedFooter.includes("已展开 2 个"), "footer expanded count=" + expandedFooter);
    await page.locator(".zip-list__tool", { hasText: "全部折叠" }).click();
    await until(async () => {
      assert((await page.locator(".zip-row").count()) === 10, "collapsed rows=" + (await page.locator(".zip-row").count()));
    });
    assert((await row("nested/deep/two.txt").count()) === 0, "nested row still rendered after collapse all");
    const collapsedFooter = (await page.locator(".zip-list__foot").textContent()) ?? "";
    assert(collapsedFooter.includes("已展开 0 个"), "footer expanded count after collapse=" + collapsedFooter);
    assert(await page.locator(".zip-list__tool", { hasText: "全部折叠" }).isDisabled(), "collapse all should disable when nothing is expanded");
  });
});

await step("no console errors during the ZIP preview suite", async () => {
  assert(errors.length === 0, "console errors: " + errors.slice(0, 4).join(" | "));
});

console.log("\nSUMMARY " + JSON.stringify({ results, errors: errors.slice(0, 8) }, null, 2));
await browser.close();
if (results.some((entry) => !entry.ok) || errors.length > 0) harness.markFailed();
});

harness.finish();
