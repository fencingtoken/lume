import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";

const base = process.env.LUME_URL ?? "http://127.0.0.1:5183";
const shots = process.env.LUME_SHOTS ?? ".screenshots";
const results = [];
const consoleErrors = [];
const expectedConsoleErrors = [];
const expectedProblems = [];

function watch(page, bucket) {
  page.on("pageerror", (error) => bucket.push({ type: "pageerror", text: String(error) }));
  page.on("console", (message) => {
    if (message.type() === "error") bucket.push({ type: "console", text: message.text() });
  });
}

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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function openScene(page, query) {
  await page.goto(base + "/?" + query, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(document.querySelector(".app")), null, { timeout: 30000 });
}

async function waitState(page, state) {
  await page.waitForFunction(
    (wanted) => document.querySelector(".media-root")?.getAttribute("data-media-state") === wanted,
    state,
    { timeout: 30000 },
  );
}

async function blobInfo(page, url) {
  return page.evaluate(async (source) => {
    try {
      const response = await fetch(source);
      const blob = await response.blob();
      return { ok: true, type: blob.type, size: blob.size };
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }, url);
}

await mkdir(shots, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

const page = await context.newPage();
watch(page, consoleErrors);

await step("video scene: loading state, then real mp4 metadata", async () => {
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const asset = "**/demo/agent-demo.mp4";
  await page.route(asset, async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await page.goto(base + "/?scene=video&theme=ink&lang=zh", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(document.querySelector(".media-root")), null, { timeout: 30000 });
    await waitState(page, "loading");
    const loadingText = await page.locator(".media-state").innerText();
    assert(loadingText.includes("正在加载媒体"), "loading copy missing: " + JSON.stringify(loadingText));
  } finally {
    release();
  }
  await waitState(page, "ready");
  await page.unroute(asset);

  const info = await page.evaluate(() => {
    const video = document.querySelector("video.media-video__el");
    if (!(video instanceof HTMLVideoElement)) return null;
    const box = video.getBoundingClientRect();
    return {
      duration: video.duration,
      readyState: video.readyState,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      paused: video.paused,
      autoplay: video.autoplay,
      controls: video.controls,
      preload: video.preload,
      src: video.src,
      width: box.width,
      height: box.height,
    };
  });
  assert(info, "video element missing");
  assert(Math.abs(info.duration - 6) < 0.2, "duration=" + info.duration);
  assert(info.readyState >= 1, "readyState=" + info.readyState);
  assert(info.videoWidth === 1280 && info.videoHeight === 720, "video size=" + info.videoWidth + "x" + info.videoHeight);
  assert(info.paused === true, "video autoplayed");
  assert(info.autoplay === false, "autoplay attribute present");
  assert(info.controls === true, "native controls missing");
  assert(info.preload === "metadata", "preload=" + info.preload);
  assert(info.src.startsWith("blob:"), "src is not a blob URL: " + info.src);
  assert(info.width > 600 && info.height > 300, "video not laid out: " + JSON.stringify(info));

  const blob = await blobInfo(page, info.src);
  assert(blob.ok && blob.type === "video/mp4", "blob type=" + JSON.stringify(blob));
  assert(blob.size > 90_000, "blob size=" + blob.size);

  const toolbar = await page.locator(".media-toolbar").innerText();
  assert(toolbar.includes("agent-demo.mp4"), "filename missing from toolbar");
  assert(toolbar.includes("MP4"), "format badge missing from toolbar");
  assert(toolbar.includes("91.1 KB"), "size missing from toolbar: " + JSON.stringify(toolbar));
  assert(toolbar.includes("0:06"), "duration missing from toolbar: " + JSON.stringify(toolbar));
  assert(/1280\s*×\s*720/.test(toolbar), "dimensions missing from toolbar");
  assert(toolbar.includes("只读预览"), "read-only hint missing from toolbar");
  assert(await page.locator(".media-toolbar__readonly").isVisible(), "read-only hint hidden");
  assert((await page.locator(".media-toolbar .lm-icon-btn").count()) >= 1, "open-external button missing");

  await page.screenshot({ path: shots + "/video-ink.png" });
});

await step("audio scene: local mp3 in a centered card", async () => {
  await openScene(page, "scene=audio&theme=ink&lang=zh");
  await waitState(page, "ready");

  const info = await page.evaluate(() => {
    const audio = document.querySelector("audio.media-audio-card__player");
    if (!(audio instanceof HTMLAudioElement)) return null;
    const box = audio.getBoundingClientRect();
    const card = document.querySelector(".media-audio-card")?.getBoundingClientRect();
    return {
      duration: audio.duration,
      readyState: audio.readyState,
      paused: audio.paused,
      autoplay: audio.autoplay,
      controls: audio.controls,
      preload: audio.preload,
      src: audio.src,
      width: box.width,
      height: box.height,
      cardWidth: card?.width ?? 0,
      eyebrow: document.querySelector(".media-audio-card__eyebrow")?.textContent ?? "",
    };
  });
  assert(info, "audio element missing");
  assert(Math.abs(info.duration - 12) < 0.3, "duration=" + info.duration);
  assert(info.readyState >= 1, "readyState=" + info.readyState);
  assert(info.paused === true, "audio autoplayed");
  assert(info.autoplay === false, "autoplay attribute present");
  assert(info.controls === true, "native controls missing");
  assert(info.preload === "metadata", "preload=" + info.preload);
  assert(info.src.startsWith("blob:"), "src is not a blob URL: " + info.src);
  assert(info.cardWidth >= 480 && info.cardWidth <= 640, "card width=" + info.cardWidth);
  assert(info.width > 300, "player width=" + info.width);
  assert(info.eyebrow.length > 0, "audio card eyebrow missing");

  const blob = await blobInfo(page, info.src);
  assert(blob.ok && blob.type === "audio/mpeg", "blob type=" + JSON.stringify(blob));
  assert(blob.size > 40_000, "blob size=" + blob.size);

  const toolbar = await page.locator(".media-toolbar").innerText();
  assert(toolbar.includes("ambient.mp3"), "filename missing from toolbar");
  assert(toolbar.includes("MP3"), "format badge missing from toolbar");
  assert(toolbar.includes("47.5 KB"), "size missing from toolbar: " + JSON.stringify(toolbar));
  assert(toolbar.includes("0:12"), "duration missing from toolbar: " + JSON.stringify(toolbar));
  assert(toolbar.includes("只读预览"), "read-only hint missing from toolbar");

  await page.screenshot({ path: shots + "/audio-ink.png" });
});

await step("blob URL is revoked when the viewer unmounts", async () => {
  const objectUrl = await page.evaluate(() => document.querySelector("audio")?.src ?? "");
  assert(objectUrl.startsWith("blob:"), "no blob URL to revoke");
  await page.keyboard.press("Meta+w");
  await page.waitForFunction(() => !document.querySelector(".media-root"), null, { timeout: 10000 });

  // Fetching the revoked URL is the assertion; Chromium logs the expected miss as a
  // resource error, so move only that entry to the expected bucket.
  const before = consoleErrors.length;
  const revoked = await page.evaluate(async (source) => {
    try {
      await fetch(source);
      return false;
    } catch {
      return true;
    }
  }, objectUrl);
  assert(revoked, "blob URL still resolves after unmount");
  const fresh = consoleErrors.splice(before);
  for (const entry of fresh) {
    if (entry.type === "console" && /ERR_FILE_NOT_FOUND|blob:/i.test(entry.text)) expectedConsoleErrors.push(entry);
    else consoleErrors.push(entry);
  }
});

await step("codec failure shows the error state, retry recovers", async () => {
  const errorPage = await context.newPage();
  watch(errorPage, expectedProblems);
  try {
    const asset = "**/demo/agent-demo.mp4";
    await errorPage.route(asset, (route) =>
      route.fulfill({ status: 200, contentType: "video/mp4", body: "this is not an mp4 file" }),
    );
    await openScene(errorPage, "scene=video&theme=ink&lang=zh");
    await waitState(errorPage, "failed");
    const state = await errorPage.locator(".media-state").innerText();
    assert(state.includes("无法播放这个文件"), "error title missing: " + JSON.stringify(state));
    assert(state.includes("暂不支持这种媒体格式"), "codec copy missing: " + JSON.stringify(state));
    assert(state.includes("重试"), "retry action missing");
    assert(state.includes("用默认应用打开"), "open-external action missing");
    await errorPage.screenshot({ path: shots + "/e2e-media-codec.png" });

    await errorPage.unroute(asset);
    await errorPage.locator(".media-state .lm-btn", { hasText: "重试" }).click();
    await waitState(errorPage, "ready");
    const duration = await errorPage.evaluate(() => document.querySelector("video")?.duration ?? 0);
    assert(Math.abs(duration - 6) < 0.3, "retry did not recover playback: duration=" + duration);
  } finally {
    await errorPage.close();
  }
});

await step("binary read failure shows the error state, retry recovers", async () => {
  const errorPage = await context.newPage();
  watch(errorPage, expectedProblems);
  try {
    const asset = "**/demo/ambient.mp3";
    await errorPage.route(asset, (route) => route.fulfill({ status: 500, contentType: "text/plain", body: "boom" }));
    await openScene(errorPage, "scene=audio&theme=ink&lang=zh");
    await waitState(errorPage, "failed");
    const state = await errorPage.locator(".media-state").innerText();
    assert(state.includes("无法播放这个文件"), "error title missing: " + JSON.stringify(state));
    assert(state.includes("重试"), "retry action missing");
    await errorPage.screenshot({ path: shots + "/e2e-media-binary.png" });

    await errorPage.unroute(asset);
    await errorPage.locator(".media-state .lm-btn", { hasText: "重试" }).click();
    await waitState(errorPage, "ready");
    const duration = await errorPage.evaluate(() => document.querySelector("audio")?.duration ?? 0);
    assert(Math.abs(duration - 12) < 0.4, "retry did not recover audio: duration=" + duration);
  } finally {
    await errorPage.close();
  }
});

await step("video and audio scenes log no console errors", async () => {
  const unexpected = consoleErrors.filter((entry) => entry.type === "pageerror" || !/favicon/i.test(entry.text));
  assert(unexpected.length === 0, JSON.stringify(unexpected.slice(0, 6)));
});

const pageErrors = expectedProblems.filter((entry) => entry.type === "pageerror");
if (pageErrors.length) {
  console.log("error-scenario page errors:", JSON.stringify(pageErrors.slice(0, 4)));
}

console.log(
  "\nSUMMARY " +
    JSON.stringify({ results, consoleErrors, expectedConsoleErrors, errorScenarioPageErrors: pageErrors }, null, 2),
);
await context.close();
await browser.close();
process.exitCode = results.every((result) => result.ok) && pageErrors.length === 0 ? 0 : 1;
