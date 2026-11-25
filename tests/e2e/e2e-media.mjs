import { baseUrl, frames, getBrowser, shot, until } from "./harness.mjs";
import { mkdir } from "node:fs/promises";

const base = baseUrl;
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

async function waitState(page, state, timeout = 30000) {
  await page.waitForFunction(
    (wanted) => document.querySelector(".media-root")?.getAttribute("data-media-state") === wanted,
    state,
    { timeout },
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

/** Current CSS rotation of the record in degrees (transform matrix -> atan2). */
async function discAngle(page) {
  return page.evaluate(() => {
    const el = document.querySelector(".vinyl__disc");
    if (!el) return null;
    const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    return (Math.atan2(matrix.b, matrix.a) * 180) / Math.PI;
  });
}

function angleDelta(from, to) {
  return ((to - from + 540) % 360) - 180;
}

async function waitPaused(page, paused) {
  await page.waitForFunction(
    (wanted) => {
      const audio = document.querySelector("audio.media-audio__el");
      return audio instanceof HTMLAudioElement && audio.paused === wanted;
    },
    paused,
    { timeout: 10000 },
  );
}

/** Wait until the record's CSS animation reaches the expected play state. */
async function waitDiscMotion(page, playState) {
  await page.waitForFunction(
    (wanted) => {
      const disc = document.querySelector(".vinyl__disc");
      return Boolean(disc) && getComputedStyle(disc).animationPlayState === wanted;
    },
    playState,
    { timeout: 10000 },
  );
}

await mkdir(shots, { recursive: true });
const browser = await getBrowser();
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

  await shot(page, { path: shots + "/video-ink.png" });
});

await step("audio scene: large vinyl stage, hidden audio, real mp3 metadata", async () => {
  await openScene(page, "scene=audio&theme=ink&lang=zh");
  await waitState(page, "ready");

  const info = await page.evaluate(() => {
    const audio = document.querySelector("audio.media-audio__el");
    if (!(audio instanceof HTMLAudioElement)) return null;
    const box = audio.getBoundingClientRect();
    const art = document.querySelector(".media-audio__art")?.getBoundingClientRect();
    const stage = document.querySelector(".media-stage");
    const disc = document.querySelector(".vinyl__disc");
    const label = document.querySelector(".vinyl__label");
    const play = document.querySelector(".media-audio__play");
    const seek = document.querySelector(".media-audio__seek");
    return {
      duration: audio.duration,
      readyState: audio.readyState,
      paused: audio.paused,
      autoplay: audio.autoplay,
      controls: audio.controls,
      hasControls: audio.hasAttribute("controls"),
      preload: audio.preload,
      src: audio.src,
      audioWidth: box.width,
      audioHeight: box.height,
      artWidth: art?.width ?? 0,
      artHeight: art?.height ?? 0,
      playWidth: play?.getBoundingClientRect().width ?? 0,
      playLabel: play?.getAttribute("aria-label") ?? "",
      discAria: document.querySelector(".vinyl")?.getAttribute("aria-label") ?? "",
      discAnimation: disc ? getComputedStyle(disc).animationName : "",
      discDuration: disc ? getComputedStyle(disc).animationDuration : "",
      discPlayState: disc ? getComputedStyle(disc).animationPlayState : "",
      labelText: label?.innerText ?? "",
      eyebrow: document.querySelector(".media-audio__eyebrow")?.innerText ?? "",
      chips: Array.from(document.querySelectorAll(".media-audio__chip")).map((node) => node.textContent?.trim() ?? ""),
      playingAttr: document.querySelector(".media-audio")?.getAttribute("data-playing"),
      seekLabel: seek?.getAttribute("aria-label") ?? "",
      seekValueText: seek?.getAttribute("aria-valuetext") ?? "",
      volumeLabel: document.querySelector(".media-audio__vol")?.getAttribute("aria-label") ?? "",
      muteLabel: document.querySelector(".media-audio__mute")?.getAttribute("aria-label") ?? "",
      times: document.querySelector(".media-audio__times")?.innerText ?? "",
      hint: document.querySelector(".media-audio__hint")?.innerText ?? "",
      external: document.querySelector(".media-audio__external")?.innerText ?? "",
      docScrollWidth: document.documentElement.scrollWidth,
      stage: stage ? { scrollW: stage.scrollWidth, clientW: stage.clientWidth, scrollH: stage.scrollHeight, clientH: stage.clientHeight } : null,
    };
  });
  assert(info, "audio element missing");
  assert(Math.abs(info.duration - 12) < 0.3, "duration=" + info.duration);
  assert(info.readyState >= 1, "readyState=" + info.readyState);
  assert(info.paused === true, "audio autoplayed");
  assert(info.autoplay === false, "autoplay attribute present");
  assert(info.controls === false, "native audio controls still exposed");
  assert(info.hasControls === false, "controls attribute still on the element");
  assert(info.preload === "metadata", "preload=" + info.preload);
  assert(info.src.startsWith("blob:"), "src is not a blob URL: " + info.src);
  assert(info.audioWidth <= 2 && info.audioHeight <= 2, "audio element is visible: " + info.audioWidth + "x" + info.audioHeight);

  // The record fills the stage: size follows the pane width, so assert the
  // proportion and the cap rather than one pixel window.
  const stageWidth = info.stage?.clientW ?? 0;
  assert(info.artWidth >= Math.max(280, stageWidth * 0.45) && info.artWidth <= 500, "record width=" + info.artWidth + " stage=" + stageWidth);
  assert(Math.abs(info.artWidth - info.artHeight) < 1, "record is not circular");
  assert(info.playWidth >= 48, "play button too small: " + info.playWidth);
  assert(info.playLabel === "播放", "play aria-label=" + info.playLabel);
  assert(info.discAria.includes("黑胶"), "disc aria-label=" + info.discAria);
  assert(/media-vinyl-spin/.test(info.discAnimation), "disc animation=" + info.discAnimation);
  assert(info.discDuration === "20s", "disc duration=" + info.discDuration);
  assert(info.discPlayState === "paused", "disc should rest while paused: " + info.discPlayState);
  assert(info.playingAttr === "false", "data-playing=" + info.playingAttr);
  assert(info.labelText.includes("ambient.mp3") && info.labelText.includes("MP3"), "center label=" + JSON.stringify(info.labelText));
  assert(info.eyebrow.includes("本地音频") && info.eyebrow.includes("正在播放"), "eyebrow=" + JSON.stringify(info.eyebrow));
  assert(info.chips.join("|").includes("MP3") && info.chips.join("|").includes("47.5 KB") && info.chips.join("|").includes("0:12"), "chips=" + JSON.stringify(info.chips));
  assert(info.seekLabel === "进度", "seek aria-label=" + info.seekLabel);
  assert(info.seekValueText.includes("0:00") && info.seekValueText.includes("0:12"), "seek aria-valuetext=" + info.seekValueText);
  assert(info.volumeLabel === "音量", "volume aria-label=" + info.volumeLabel);
  assert(info.muteLabel === "静音", "mute aria-label=" + info.muteLabel);
  assert(info.times.includes("0:00") && info.times.includes("0:12"), "times=" + JSON.stringify(info.times));
  assert(info.hint.includes("在内存中本地播放"), "read-only hint=" + JSON.stringify(info.hint));
  assert(info.external.length > 0, "open-external action missing from the stage");
  assert(info.docScrollWidth <= 1440, "document overflows horizontally: " + info.docScrollWidth);
  assert(info.stage && info.stage.scrollW <= info.stage.clientW, "stage overflows horizontally: " + JSON.stringify(info.stage));

  const blob = await blobInfo(page, info.src);
  assert(blob.ok && blob.type === "audio/mpeg", "blob type=" + JSON.stringify(blob));
  assert(blob.size > 40_000, "blob size=" + blob.size);

  const toolbar = await page.locator(".media-toolbar").innerText();
  assert(toolbar.includes("ambient.mp3"), "filename missing from toolbar");
  assert(toolbar.includes("MP3"), "format badge missing from toolbar");
  assert(toolbar.includes("47.5 KB"), "size missing from toolbar: " + JSON.stringify(toolbar));
  assert(toolbar.includes("0:12"), "duration missing from toolbar: " + JSON.stringify(toolbar));
  assert(toolbar.includes("只读预览"), "read-only hint missing from toolbar");
  assert((await page.locator(".media-toolbar .lm-icon-btn").count()) >= 1, "toolbar open-external button missing");

  await shot(page, { path: shots + "/audio-ink.png" });
});

await step("audio: play spins the record, pause freezes it, resume continues without a jump", async () => {
  await page.locator(".media-audio__play").click();
  await waitPaused(page, false);
  await waitDiscMotion(page, "running");
  const started = await page.evaluate(() => {
    const disc = document.querySelector(".vinyl__disc");
    return {
      playState: disc ? getComputedStyle(disc).animationPlayState : "",
      animation: disc ? getComputedStyle(disc).animationName : "",
      playingAttr: document.querySelector(".media-audio")?.getAttribute("data-playing"),
      playLabel: document.querySelector(".media-audio__play")?.getAttribute("aria-label") ?? "",
    };
  });
  assert(started.playState === "running", "disc is not running: " + started.playState);
  assert(/media-vinyl-spin/.test(started.animation), "disc animation=" + started.animation);
  assert(started.playingAttr === "true", "data-playing=" + started.playingAttr);
  assert(started.playLabel === "暂停", "play aria-label=" + started.playLabel);

  const angleStart = await discAngle(page);
  let angleMoved;
  await until(async () => {
    angleMoved = await discAngle(page);
    assert(Math.abs(angleDelta(angleStart, angleMoved)) > 2, "record did not rotate: " + angleStart + " -> " + angleMoved);
  });

  await page.locator(".media-audio__play").click();
  await waitPaused(page, true);
  await waitDiscMotion(page, "paused");
  // Let the compositor settle the frozen frame first: under load the style read can
  // still return the previous animation frame for one tick.
  await frames(page, 3);
  const pausedA = await discAngle(page);
  // Absence check: a paused disc must not drift over time.
  await page.waitForTimeout(450);
  const pausedB = await discAngle(page);
  const frozen = await page.evaluate(() => {
    const disc = document.querySelector(".vinyl__disc");
    const anim = disc ? disc.getAnimations()[0] : null;
    return { currentTime: anim ? anim.currentTime : null, state: anim ? anim.playState : null };
  });
  assert(frozen.state === "paused", "animation did not pause: " + JSON.stringify(frozen));
  const pausedState = await page.evaluate(() => getComputedStyle(document.querySelector(".vinyl__disc")).animationPlayState);
  assert(pausedState === "paused", "disc still running while paused: " + pausedState);
  assert(Math.abs(angleDelta(pausedA, pausedB)) < 0.01, "record drifted while paused: " + pausedA + " -> " + pausedB);

  await page.locator(".media-audio__play").click();
  await waitPaused(page, false);
  await waitDiscMotion(page, "running");
  const resumed = await discAngle(page);
  const jump = Math.abs(angleDelta(pausedB, resumed));
  assert(jump < 8, "record jumped on resume: " + pausedB + " -> " + resumed);
  let resumedMoved;
  await until(async () => {
    resumedMoved = await discAngle(page);
    assert(Math.abs(angleDelta(resumed, resumedMoved)) > 1.5, "resumed record is not spinning: " + resumed + " -> " + resumedMoved);
  });
  await page.mouse.move(4, 4);
  await shot(page, { path: shots + "/audio-ink-playing.png" });
});

await step("audio: seek to 50%, volume, mute and keyboard controls", async () => {
  if (!(await page.evaluate(() => document.querySelector("audio.media-audio__el")?.paused))) {
    await page.locator(".media-audio__play").click();
    await waitPaused(page, true);
  }

  const seek = page.locator(".media-audio__seek");
  const seekBox = await seek.boundingBox();
  assert(seekBox, "seek bar missing");
  await page.mouse.click(seekBox.x + seekBox.width * 0.5, seekBox.y + seekBox.height / 2);
  let seeked;
  await until(async () => {
    seeked = await page.evaluate(() => ({
      current: document.querySelector("audio.media-audio__el")?.currentTime ?? -1,
      times: document.querySelector(".media-audio__times")?.innerText ?? "",
      value: Number(document.querySelector(".media-audio__seek")?.value ?? -1),
      valueText: document.querySelector(".media-audio__seek")?.getAttribute("aria-valuetext") ?? "",
      fill: getComputedStyle(document.querySelector(".media-audio__seek")).getPropertyValue("--media-fill").trim(),
    }));
    assert(seeked.current > 5.2 && seeked.current < 6.8, "seek currentTime=" + seeked.current);
    assert(seeked.value > 5.2 && seeked.value < 6.8, "seek value=" + seeked.value);
    assert(seeked.times.includes("0:06"), "seek readout=" + JSON.stringify(seeked.times));
    assert(/5\d%|6\d%/.test(seeked.fill), "seek fill=" + seeked.fill);
  });

  const vol = page.locator(".media-audio__vol");
  const volBox = await vol.boundingBox();
  assert(volBox, "volume slider missing");
  await page.mouse.click(volBox.x + volBox.width * 0.25, volBox.y + volBox.height / 2);
  let volume;
  await until(async () => {
    volume = await page.evaluate(() => ({
      volume: document.querySelector("audio.media-audio__el")?.volume ?? -1,
      muted: document.querySelector("audio.media-audio__el")?.muted,
      level: document.querySelector(".media-audio__level")?.innerText ?? "",
      valueText: document.querySelector(".media-audio__vol")?.getAttribute("aria-valuetext") ?? "",
    }));
    assert(volume.volume > 0.15 && volume.volume < 0.35, "volume=" + volume.volume);
    assert(volume.muted === false, "volume change left audio muted");
    assert(/2\d%/.test(volume.level) && /2\d%/.test(volume.valueText), "volume readout=" + JSON.stringify(volume));
  });

  await page.locator(".media-audio__mute").click();
  let muted;
  await until(async () => {
    muted = await page.evaluate(() => ({
      muted: document.querySelector("audio.media-audio__el")?.muted,
      label: document.querySelector(".media-audio__mute")?.getAttribute("aria-label") ?? "",
      level: document.querySelector(".media-audio__level")?.innerText ?? "",
    }));
    assert(muted.muted === true, "mute did not mute");
    assert(muted.label === "取消静音", "mute aria-label=" + muted.label);
    assert(muted.level.includes("0%"), "muted readout=" + muted.level);
  });

  await page.locator(".media-audio__mute").click();
  let unmuted;
  await until(async () => {
    unmuted = await page.evaluate(() => ({
      muted: document.querySelector("audio.media-audio__el")?.muted,
      label: document.querySelector(".media-audio__mute")?.getAttribute("aria-label") ?? "",
      volume: document.querySelector("audio.media-audio__el")?.volume ?? -1,
    }));
    assert(unmuted.muted === false && unmuted.label === "静音", "unmute state=" + JSON.stringify(unmuted));
    assert(unmuted.volume > 0.15, "unmute lost volume: " + unmuted.volume);
  });

  // Keyboard: focus-visible ring + Space on the play button. Re-enter the button
  // with a keyboard Tab so :focus-visible matches, as a real Tab user would.
  await page.locator(".media-audio__play").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  const focusRing = await page.evaluate(() => {
    const style = getComputedStyle(document.querySelector(".media-audio__play"));
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  assert(focusRing.outlineStyle === "solid" && parseFloat(focusRing.outlineWidth) >= 2, "play focus ring missing: " + JSON.stringify(focusRing));
  await page.keyboard.press("Space");
  await waitPaused(page, false);
  await page.keyboard.press("Space");
  await waitPaused(page, true);

  // Keyboard: arrow keys on both ranges.
  const beforeSeek = await page.evaluate(() => document.querySelector("audio.media-audio__el")?.currentTime ?? -1);
  await page.locator(".media-audio__seek").focus();
  await page.keyboard.press("ArrowRight");
  let afterSeek;
  await until(async () => {
    afterSeek = await page.evaluate(() => ({
      current: document.querySelector("audio.media-audio__el")?.currentTime ?? -1,
      valueText: document.querySelector(".media-audio__seek")?.getAttribute("aria-valuetext") ?? "",
    }));
    assert(afterSeek.current > beforeSeek + 3, "ArrowRight did not seek: " + beforeSeek + " -> " + afterSeek.current);
    assert(afterSeek.valueText.length > 0, "seek aria-valuetext missing");
  });

  const beforeVol = await page.evaluate(() => document.querySelector("audio.media-audio__el")?.volume ?? -1);
  await page.locator(".media-audio__vol").focus();
  await page.keyboard.press("ArrowLeft");
  let afterVol;
  await until(async () => {
    afterVol = await page.evaluate(() => ({
      volume: document.querySelector("audio.media-audio__el")?.volume ?? -1,
      valueText: document.querySelector(".media-audio__vol")?.getAttribute("aria-valuetext") ?? "",
    }));
    assert(afterVol.volume < beforeVol - 0.02, "ArrowLeft did not lower volume: " + beforeVol + " -> " + afterVol.volume);
    assert(afterVol.valueText.length > 0, "volume aria-valuetext missing");
  });

  // Calm, paused still at the midpoint for the ink screenshot (no focus ring).
  const finalSeek = await page.locator(".media-audio__seek").boundingBox();
  assert(finalSeek, "seek bar missing for the final still");
  await page.mouse.click(finalSeek.x + finalSeek.width * 0.5, finalSeek.y + finalSeek.height / 2);
  await frames(page);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.mouse.move(4, 4);
  await frames(page);
  await shot(page, { path: shots + "/audio-ink.png" });
});

await step("audio paper theme: English copy and paper tokens at 2x", async () => {
  await openScene(page, "scene=audio&theme=paper&lang=en");
  await waitState(page, "ready");
  const copy = await page.evaluate(() => ({
    eyebrow: document.querySelector(".media-audio__eyebrow")?.innerText ?? "",
    title: document.querySelector(".media-audio__title")?.innerText ?? "",
    play: document.querySelector(".media-audio__play")?.getAttribute("aria-label") ?? "",
    hint: document.querySelector(".media-audio__hint")?.innerText ?? "",
    external: document.querySelector(".media-audio__external")?.innerText ?? "",
    background: getComputedStyle(document.querySelector(".media-root")).backgroundColor,
  }));
  assert(/local audio/i.test(copy.eyebrow) && /now playing/i.test(copy.eyebrow), "eyebrow=" + JSON.stringify(copy.eyebrow));
  assert(copy.title === "ambient.mp3", "title=" + copy.title);
  assert(copy.play === "Play", "play aria-label=" + copy.play);
  assert(/plays locally/i.test(copy.hint), "hint=" + JSON.stringify(copy.hint));
  assert(/open in default app/i.test(copy.external), "external=" + JSON.stringify(copy.external));
  assert(copy.background === "rgb(244, 239, 230)", "paper background=" + copy.background);
  await shot(page, { path: shots + "/audio-paper.png" });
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

await step("audio stays usable at 980x620 without horizontal overflow", async () => {
  const smallContext = await browser.newContext({ viewport: { width: 980, height: 620 }, deviceScaleFactor: 2 });
  const smallPage = await smallContext.newPage();
  watch(smallPage, consoleErrors);
  try {
    await openScene(smallPage, "scene=audio&theme=ink&lang=zh");
    await waitState(smallPage, "ready");
    // Under parallel load the pane can still be settling when the player
    // reports ready; wait until the compact flag matches the measured width.
    await smallPage.waitForFunction(() => {
      const root = document.querySelector(".media-audio");
      return Boolean(root) && (root.getAttribute("data-compact") === "true") === (root.clientWidth < 560);
    }, null, { timeout: 3000 });
    const layout = await smallPage.evaluate(() => {
      const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
      const art = rect(".media-audio__art");
      const panel = rect(".media-audio__panel");
      const seek = rect(".media-audio__seek");
      const play = rect(".media-audio__play");
      const stage = document.querySelector(".media-stage");
      const footer = rect(".media-audio__external");
      return {
        viewport: { w: innerWidth, h: innerHeight },
        compact: document.querySelector(".media-audio")?.getAttribute("data-compact"),
        root: rect(".media-audio"),
        inner: rect(".media-audio__inner"),
        art: art ? { w: art.width, h: art.height } : null,
        panel: panel ? { w: panel.width, h: panel.height } : null,
        seek: seek ? { w: seek.width } : null,
        play: play ? { w: play.width, h: play.height } : null,
        footerVisible: Boolean(footer && footer.width > 0),
        docScrollWidth: document.documentElement.scrollWidth,
        stage: stage ? { scrollW: stage.scrollWidth, clientW: stage.clientWidth } : null,
      };
    });
    const stageWidth = layout.stage?.clientW ?? 0;
    assert(
      layout.art && layout.art.w >= Math.max(170, stageWidth * 0.4) && layout.art.w <= 340,
      "record width at 980=" + JSON.stringify(layout.art) + " stage=" + stageWidth,
    );
    assert(Math.abs(layout.art.w - layout.art.h) < 1, "record is not circular at 980");
    assert(
      layout.panel && layout.panel.w >= 200,
      "panel too narrow at 980: " + JSON.stringify({ compact: layout.compact, root: layout.root, inner: layout.inner, art: layout.art, panel: layout.panel }),
    );
    assert(layout.seek && layout.seek.w >= 140, "seek bar too narrow at 980: " + JSON.stringify(layout.seek));
    assert(layout.play && layout.play.w >= 44, "play button too small at 980");
    assert(layout.footerVisible, "open-external action hidden at 980");
    assert(layout.docScrollWidth <= 980, "document overflows horizontally: " + layout.docScrollWidth);
    assert(layout.stage && layout.stage.scrollW <= layout.stage.clientW, "stage overflows horizontally: " + JSON.stringify(layout.stage));
    await shot(smallPage, { path: shots + "/audio-980.png" });
  } finally {
    await smallContext.close();
  }
});

await step("audio respects prefers-reduced-motion and the in-app reduce-motion setting", async () => {
  const reducedContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  const reducedPage = await reducedContext.newPage();
  watch(reducedPage, consoleErrors);
  try {
    await openScene(reducedPage, "scene=audio&theme=ink&lang=zh");
    await waitState(reducedPage, "ready");
    await reducedPage.locator(".media-audio__play").click();
    await waitPaused(reducedPage, false);
    const osReduced = await reducedPage.evaluate(() => {
      const disc = document.querySelector(".vinyl__disc");
      return {
        animation: disc ? getComputedStyle(disc).animationName : "",
        transform: disc ? getComputedStyle(disc).transform : "",
      };
    });
    assert(osReduced.animation === "none", "OS reduced motion still animates: " + osReduced.animation);
    // Absence check: the disc must stay still for a while under reduced motion.
    await reducedPage.waitForTimeout(350);
    const osReducedLater = await reducedPage.evaluate(() => getComputedStyle(document.querySelector(".vinyl__disc")).transform);
    assert(osReduced.transform === osReducedLater, "record moved under prefers-reduced-motion");
  } finally {
    await reducedContext.close();
  }

  const appContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const appPage = await appContext.newPage();
  watch(appPage, consoleErrors);
  try {
    await openScene(appPage, "scene=audio&theme=ink&lang=zh");
    await waitState(appPage, "ready");
    await appPage.evaluate(() => {
      document.documentElement.dataset.reduceMotion = "true";
    });
    await appPage.locator(".media-audio__play").click();
    await waitPaused(appPage, false);
    const appReduced = await appPage.evaluate(() => ({
      animation: getComputedStyle(document.querySelector(".vinyl__disc")).animationName,
      transform: getComputedStyle(document.querySelector(".vinyl__disc")).transform,
    }));
    assert(appReduced.animation === "none", "in-app reduced motion still animates: " + appReduced.animation);
    // Absence check: the disc must stay still for a while under reduced motion.
    await appPage.waitForTimeout(350);
    const appReducedLater = await appPage.evaluate(() => getComputedStyle(document.querySelector(".vinyl__disc")).transform);
    assert(appReduced.transform === appReducedLater, "record moved under data-reduce-motion");
  } finally {
    await appContext.close();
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
    // Chromium occasionally takes a while to demux the deliberately broken mp4 and
    // emit MEDIA_ERR_SRC_NOT_SUPPORTED; give this one step a wider window.
    await waitState(errorPage, "failed", 60000);
    const state = await errorPage.locator(".media-state").innerText();
    assert(state.includes("无法播放这个文件"), "error title missing: " + JSON.stringify(state));
    assert(state.includes("暂不支持这种媒体格式"), "codec copy missing: " + JSON.stringify(state));
    assert(state.includes("重试"), "retry action missing");
    assert(state.includes("用默认应用打开"), "open-external action missing");
    await shot(errorPage, { path: shots + "/e2e-media-codec.png" });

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
    await shot(errorPage, { path: shots + "/e2e-media-binary.png" });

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
