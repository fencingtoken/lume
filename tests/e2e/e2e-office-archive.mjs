import { readFile } from "node:fs/promises";
import { animationsDone, baseUrl, frames, getBrowser, quiet, shot, until } from "./harness.mjs";
import process from "node:process";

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
  if (request.resourceType() === "script" && request.failure()?.errorText === "net::ERR_ABORTED") return;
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
  await page.goto(base + "/?scene=" + scene + "&theme=" + theme + "&lang=" + lang, { waitUntil: "networkidle" });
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
if (results.some((entry) => !entry.ok) || errors.length > 0) process.exitCode = 1;
