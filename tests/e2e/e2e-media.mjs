import { baseUrl, frames, getBrowser, isWebKit, shot, until } from "./harness.mjs";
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

async function waitMediaPaused(page, selector, paused) {
  await page.waitForFunction(
    ([sel, wanted]) => {
      const media = document.querySelector(sel);
      return media instanceof HTMLMediaElement && media.paused === wanted;
    },
    [selector, paused],
    { timeout: 10000 },
  );
}

async function mediaState(page, selector) {
  return page.evaluate((sel) => {
    const media = document.querySelector(sel);
    if (!(media instanceof HTMLMediaElement)) return null;
    return {
      paused: media.paused,
      currentTime: media.currentTime,
      duration: media.duration,
      rate: media.playbackRate,
      loop: media.loop,
      muted: media.muted,
      volume: media.volume,
    };
  }, selector);
}

async function setTime(page, selector, seconds) {
  await page.evaluate(([sel, value]) => {
    const media = document.querySelector(sel);
    if (media instanceof HTMLMediaElement) media.currentTime = value;
  }, [selector, seconds]);
}

/** Rotation of an element in degrees from its computed transform matrix. */
async function rotationOf(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const transform = getComputedStyle(el).transform;
    if (!transform || transform === "none") return 0;
    const matrix = new DOMMatrixReadOnly(transform);
    return (Math.atan2(matrix.b, matrix.a) * 180) / Math.PI;
  }, selector);
}

/**
 * Opens the speed menu from the button inside scope and checks it is anchored to
 * that button (above or below it, horizontally over it) and inside the window.
 */
async function openSpeedMenu(page, scope) {
  await page.locator(scope + " .media-speed").click();
  await page.locator(".media-speed-menu").waitFor({ state: "visible", timeout: 5000 });
  return until(async () => {
    const geometry = await page.evaluate((sel) => {
      const button = document.querySelector(sel + " .media-speed")?.getBoundingClientRect();
      const menu = document.querySelector(".media-speed-menu")?.getBoundingClientRect();
      if (!button || !menu) return null;
      return {
        button: { top: button.top, bottom: button.bottom, left: button.left, right: button.right },
        menu: { top: menu.top, bottom: menu.bottom, left: menu.left, right: menu.right, height: menu.height },
        viewport: { w: innerWidth, h: innerHeight },
        expanded: document.querySelector(sel + " .media-speed")?.getAttribute("aria-expanded"),
      };
    }, scope);
    assert(geometry, "speed menu or button missing");
    const { button, menu, viewport } = geometry;
    assert(menu.top >= 0 && menu.left >= 0 && menu.bottom <= viewport.h && menu.right <= viewport.w, "speed menu leaves the window: " + JSON.stringify(geometry));
    const above = menu.bottom <= button.top + 0.5 && button.top - menu.bottom <= 12;
    const below = menu.top >= button.bottom - 0.5 && menu.top - button.bottom <= 12;
    assert(above || below, "speed menu is not next to its button: " + JSON.stringify(geometry));
    const centre = (button.left + button.right) / 2;
    assert(centre >= menu.left && centre <= menu.right, "speed menu is not over its button: " + JSON.stringify(geometry));
    assert(geometry.expanded === "true", "speed button aria-expanded=" + geometry.expanded);
    return geometry;
  });
}

async function pickSpeed(page, label) {
  await page.locator(".media-speed-menu .lm-menu__item", { hasText: label }).first().click();
  await page.locator(".media-speed-menu").waitFor({ state: "detached", timeout: 5000 });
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
  assert(info.controls === false, "native controls still on the video");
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

await step("video: custom control bar plays, skips, loops, changes speed and auto-hides", async () => {
  const video = "video.media-video__el";
  const chrome = () => page.evaluate(() => document.querySelector(".media-player")?.getAttribute("data-chrome"));
  assert((await chrome()) === "shown", "bar hidden while paused");
  const labels = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".media-player__bar button")).map((node) => node.getAttribute("aria-label") ?? ""),
  );
  for (const wanted of ["播放", "后退 15 秒", "前进 15 秒", "播放速度 1×", "循环播放", "静音", "全屏"]) {
    assert(labels.includes(wanted), "bar control missing: " + wanted + " in " + JSON.stringify(labels));
  }
  const time = await page.locator(".media-player__time").innerText();
  assert(/0:00\s*\/\s*0:06/.test(time), "bar time=" + JSON.stringify(time));

  await page.locator(".media-player__loop").click();
  assert((await mediaState(page, video)).loop === true, "loop did not turn on");
  assert((await page.locator(".media-player__loop").getAttribute("aria-pressed")) === "true", "loop aria-pressed");

  await page.locator(".media-player__play").click();
  await waitMediaPaused(page, video, false);
  await until(async () => assert((await page.locator(".media-player__play").getAttribute("aria-label")) === "暂停", "play label after play"));

  // Auto-hide: pointer resting on the picture while playing hides bar and cursor.
  const box = await page.locator(".media-player").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.waitForFunction(() => document.querySelector(".media-player")?.getAttribute("data-chrome") === "hidden", null, { timeout: 6000 });
  const hidden = await page.evaluate(() => ({
    opacity: getComputedStyle(document.querySelector(".media-player__chrome")).opacity,
    cursor: getComputedStyle(document.querySelector(".media-video__el")).cursor,
  }));
  assert(hidden.cursor === "none", "cursor still visible with the bar hidden: " + JSON.stringify(hidden));
  await page.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 3 + 10);
  await page.waitForFunction(() => document.querySelector(".media-player")?.getAttribute("data-chrome") === "shown", null, { timeout: 3000 });

  // An open speed menu pins the bar; the menu sits next to its button, in the window.
  await openSpeedMenu(page, ".media-player");
  await page.mouse.move(box.x + 8, box.y + 8);
  await page.waitForTimeout(2300); // absence check: the bar must not hide while the menu is open
  assert((await chrome()) === "shown", "bar hid while the speed menu was open");
  await pickSpeed(page, "1.5×");
  await until(async () => {
    const state = await mediaState(page, video);
    assert(Math.abs(state.rate - 1.5) < 0.01, "rate=" + state.rate);
    assert((await page.locator(".media-player .media-speed").innerText()).trim() === "1.5×", "speed button text");
  });

  await page.locator(".media-player__play").click();
  await waitMediaPaused(page, video, true);
  await page.waitForFunction(() => document.querySelector(".media-player")?.getAttribute("data-chrome") === "shown", null, { timeout: 3000 });

  await setTime(page, video, 1);
  await page.locator(".media-player__forward").click();
  await until(async () => assert((await mediaState(page, video)).currentTime > 5.9, "forward 15 did not reach the end"));
  await page.locator(".media-player__back").click();
  await until(async () => assert((await mediaState(page, video)).currentTime < 0.1, "back 15 did not reach the start"));
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 20);
  await shot(page, { path: shots + "/video-ink-bar.png" });
});

await step("video: keyboard shortcuts on the focused player, never while typing", async () => {
  const video = "video.media-video__el";
  await page.locator(".media-player").focus();
  await page.keyboard.press("k");
  await waitMediaPaused(page, video, false);
  await page.keyboard.press("Space");
  await waitMediaPaused(page, video, true);
  await setTime(page, video, 0.5);
  await page.keyboard.press("ArrowRight");
  await until(async () => assert(Math.abs((await mediaState(page, video)).currentTime - 5.5) < 0.3, "ArrowRight did not skip 5s"));
  await page.keyboard.press("Shift+ArrowLeft");
  await until(async () => assert((await mediaState(page, video)).currentTime < 0.1, "Shift+ArrowLeft did not skip 15s back"));
  await page.keyboard.press("m");
  await until(async () => assert((await mediaState(page, video)).muted === true, "M did not mute"));
  await page.keyboard.press("m");
  await until(async () => assert((await mediaState(page, video)).muted === false, "M did not unmute"));
  const before = (await mediaState(page, video)).volume;
  await page.keyboard.press("ArrowDown");
  await until(async () => assert((await mediaState(page, video)).volume < before - 0.02, "ArrowDown did not lower volume"));

  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "e2e-typing";
    document.body.append(input);
    input.focus();
  });
  await page.keyboard.press("Space");
  await page.keyboard.press("k");
  await frames(page, 3);
  assert((await mediaState(page, video)).paused === true, "typing elsewhere controlled the video");
  await page.evaluate(() => document.getElementById("e2e-typing")?.remove());
});

await step("audio scene: vinyl stage, one owner per fact, hidden audio, real mp3 metadata", async () => {
  await openScene(page, "scene=audio&theme=ink&lang=zh");
  await waitState(page, "ready");
  const info = await page.evaluate(() => {
    const audio = document.querySelector("audio.media-audio__el");
    if (!(audio instanceof HTMLAudioElement)) return null;
    const rect = (sel) => {
      const box = document.querySelector(sel)?.getBoundingClientRect();
      return box ? { x: box.x, y: box.y, w: box.width, h: box.height } : null;
    };
    const disc = document.querySelector(".vinyl__disc");
    const title = document.querySelector(".media-audio__title");
    const stage = document.querySelector(".media-stage");
    const root = document.querySelector(".media-root");
    return {
      duration: audio.duration,
      paused: audio.paused,
      autoplay: audio.autoplay,
      hasControls: audio.hasAttribute("controls"),
      preload: audio.preload,
      src: audio.src,
      audio: rect("audio.media-audio__el"),
      art: rect(".media-audio__art"),
      inner: rect(".media-audio__inner"),
      panel: rect(".media-audio__panel"),
      stageBox: rect(".media-stage"),
      layout: document.querySelector(".media-audio")?.getAttribute("data-layout"),
      playWidth: rect(".media-audio__play")?.w ?? 0,
      playLabel: document.querySelector(".media-audio__play")?.getAttribute("aria-label") ?? "",
      discAria: document.querySelector(".vinyl")?.getAttribute("aria-label") ?? "",
      discAnimation: disc ? getComputedStyle(disc).animationName : "",
      discDuration: disc ? getComputedStyle(disc).animationDuration : "",
      discPlayState: disc ? getComputedStyle(disc).animationPlayState : "",
      discColor: disc ? getComputedStyle(disc).backgroundColor : "",
      printInDisc: Boolean(document.querySelector(".vinyl__disc .vinyl__label-text")) && Boolean(document.querySelector(".vinyl__disc .vinyl__rim-mark")),
      lightOutsideDisc: Boolean(document.querySelector(".vinyl > .vinyl__light")) && !document.querySelector(".vinyl__disc .vinyl__light"),
      title: title?.textContent ?? "",
      titleTip: title?.getAttribute("title") ?? "",
      titleFont: title ? { size: getComputedStyle(title).fontSize, family: getComputedStyle(title).fontFamily, weight: getComputedStyle(title).fontWeight } : null,
      times: Array.from(document.querySelectorAll(".media-audio__time")).map((node) => node.textContent ?? ""),
      timeNumeric: getComputedStyle(document.querySelector(".media-audio__time")).fontVariantNumeric,
      timeSize: getComputedStyle(document.querySelector(".media-audio__time")).fontSize,
      seekValueText: document.querySelector(".media-audio .media-seek__input")?.getAttribute("aria-valuetext") ?? "",
      muteLabel: document.querySelector(".media-audio .media-volume__mute")?.getAttribute("aria-label") ?? "",
      popVisibility: getComputedStyle(document.querySelector(".media-audio .media-volume__pop")).visibility,
      stageText: document.querySelector(".media-stage")?.innerText ?? "",
      rootText: root?.innerText ?? "",
      externalCount: root?.querySelectorAll('[aria-label="用默认应用打开"]').length ?? 0,
      removed: [".media-audio__eyebrow", ".media-audio__chip", ".media-audio__foot", ".vinyl__label-name"].filter((sel) => document.querySelector(sel)),
      docScrollWidth: document.documentElement.scrollWidth,
      stage: stage ? { scrollW: stage.scrollWidth, clientW: stage.clientWidth, scrollH: stage.scrollHeight, clientH: stage.clientHeight } : null,
    };
  });
  assert(info, "audio element missing");
  assert(Math.abs(info.duration - 12) < 0.3, "duration=" + info.duration);
  assert(info.paused && !info.autoplay && !info.hasControls && info.preload === "metadata", "audio element=" + JSON.stringify(info));
  assert(info.src.startsWith("blob:"), "src is not a blob URL: " + info.src);
  assert(info.audio.w <= 2 && info.audio.h <= 2, "audio element is visible");

  // The record stays the hero, and record + panel are one unit centred in the pane.
  const stageW = info.stage.clientW;
  assert(info.art.w >= Math.max(280, stageW * 0.45) && info.art.w <= 522, "record width=" + info.art.w + " stage=" + stageW);
  assert(Math.abs(info.art.w - info.art.h) < 1, "record is not circular");
  assert(info.panel.w >= 320, "panel too narrow: " + JSON.stringify(info.panel));
  const cx = info.inner.x + info.inner.w / 2;
  const cy = info.inner.y + info.inner.h / 2;
  assert(Math.abs(cx - (info.stageBox.x + info.stageBox.w / 2)) < 2, "unit off-centre horizontally: " + JSON.stringify(info));
  assert(Math.abs(cy - (info.stageBox.y + info.stageBox.h / 2)) < 2, "unit off-centre vertically: " + JSON.stringify(info));
  const gapTop = info.inner.y - info.stageBox.y;
  assert(gapTop < 130, "empty band above the unit: " + gapTop);

  assert(info.playWidth >= 48 && info.playLabel === "播放", "play=" + info.playWidth + " " + info.playLabel);
  assert(info.discAria.includes("黑胶"), "disc aria-label=" + info.discAria);
  assert(/media-vinyl-spin/.test(info.discAnimation) && info.discDuration === "20s", "disc animation=" + info.discAnimation + " " + info.discDuration);
  assert(info.discPlayState === "paused", "disc should rest while paused: " + info.discPlayState);
  assert(info.discColor !== "rgb(0, 0, 0)" && info.discColor !== "rgba(0, 0, 0, 0)", "disc base colour=" + info.discColor);
  assert(info.printInDisc && info.lightOutsideDisc, "print must turn with the disc and the light must not");

  assert(info.title === "ambient" && info.titleTip.includes("ambient.mp3"), "title=" + info.title + " tip=" + info.titleTip);
  assert(info.titleFont.size === "22px" && !/Newsreader|Georgia/.test(info.titleFont.family) && Number(info.titleFont.weight) >= 600, "title font=" + JSON.stringify(info.titleFont));
  assert(info.times.join("|") === "0:00|0:12", "times=" + JSON.stringify(info.times));
  assert(/tabular-nums/.test(info.timeNumeric) && parseFloat(info.timeSize) >= 12, "time type=" + info.timeNumeric + " " + info.timeSize);
  assert(info.seekValueText === "0:00 / 0:12", "seek aria-valuetext=" + info.seekValueText);
  assert(info.muteLabel === "静音" && info.popVisibility === "hidden", "volume=" + info.muteLabel + " " + info.popVisibility);

  // Each fact once: the header owns name/format/size/duration and open-externally.
  assert(info.removed.length === 0, "old duplicate surfaces still render: " + info.removed.join(", "));
  for (const fact of ["ambient.mp3", "MP3", "47.5 KB"]) {
    const count = info.rootText.split(fact).length - 1;
    assert(count === 1, fact + " appears " + count + "x in the viewer");
    assert(!info.stageText.includes(fact), fact + " repeated on the stage");
  }
  assert(info.externalCount === 1, "open-external count=" + info.externalCount);
  assert(!/正在播放|在内存中本地播放/.test(info.rootText), "removed copy still visible");
  assert(info.docScrollWidth <= 1440, "document overflows horizontally: " + info.docScrollWidth);
  assert(info.stage.scrollW <= info.stage.clientW && info.stage.scrollH <= info.stage.clientH, "stage overflows: " + JSON.stringify(info.stage));

  const toolbar = await page.locator(".media-toolbar").innerText();
  for (const fact of ["ambient.mp3", "MP3", "47.5 KB", "0:12", "只读预览"]) assert(toolbar.includes(fact), fact + " missing from toolbar");
  await shot(page, { path: shots + "/audio-ink.png" });
});

await step("audio: play spins the print under a fixed light, pause freezes it, the arm swings on", async () => {
  const restArm = await rotationOf(page, ".vinyl__arm-swing");
  await page.locator(".media-audio__play").click();
  await waitPaused(page, false);
  await waitDiscMotion(page, "running");
  const started = await page.evaluate(() => ({
    playingAttr: document.querySelector(".media-audio")?.getAttribute("data-playing"),
    playLabel: document.querySelector(".media-audio__play")?.getAttribute("aria-label") ?? "",
  }));
  assert(started.playingAttr === "true" && started.playLabel === "暂停", "started=" + JSON.stringify(started));

  const angleStart = await discAngle(page);
  await until(async () => {
    const moved = await discAngle(page);
    assert(Math.abs(angleDelta(angleStart, moved)) > 2, "record did not rotate: " + angleStart + " -> " + moved);
  });
  assert((await rotationOf(page, ".vinyl__light")) === 0, "the reflection turns with the record");
  await until(async () => {
    const arm = await rotationOf(page, ".vinyl__arm-swing");
    assert(arm - restArm > 10, "tonearm did not swing onto the record: " + restArm + " -> " + arm);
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
    const anim = disc ? disc.getAnimations().find((item) => item.animationName === "media-vinyl-spin") : null;
    return { state: anim ? anim.playState : null };
  });
  assert(frozen.state === "paused", "animation did not pause: " + JSON.stringify(frozen));
  assert(Math.abs(angleDelta(pausedA, pausedB)) < 0.01, "record drifted while paused: " + pausedA + " -> " + pausedB);
  await until(async () => {
    const arm = await rotationOf(page, ".vinyl__arm-swing");
    assert(Math.abs(arm - restArm) < 0.5, "tonearm did not lift back: " + arm);
  });

  await page.locator(".media-audio__play").click();
  await waitPaused(page, false);
  await waitDiscMotion(page, "running");
  const resumed = await discAngle(page);
  assert(Math.abs(angleDelta(pausedB, resumed)) < 8, "record jumped on resume: " + pausedB + " -> " + resumed);
  await until(async () => {
    const moved = await discAngle(page);
    assert(Math.abs(angleDelta(resumed, moved)) > 1.5, "resumed record is not spinning: " + resumed + " -> " + moved);
  });
  await page.mouse.move(4, 4);
  await shot(page, { path: shots + "/audio-ink-playing.png" });
  await page.locator(".media-audio__play").click();
  await waitPaused(page, true);
});

await step("audio: seek, volume popover, mute, skip, speed and loop", async () => {
  const audio = "audio.media-audio__el";
  const seek = await page.locator(".media-audio .media-seek__input").boundingBox();
  await page.mouse.click(seek.x + seek.width * 0.5, seek.y + seek.height / 2);
  await until(async () => {
    const state = await page.evaluate(() => ({
      current: document.querySelector("audio.media-audio__el")?.currentTime ?? -1,
      readout: document.querySelector(".media-audio__time")?.textContent ?? "",
      duration: document.querySelector("audio.media-audio__el")?.duration ?? NaN,
      fill: getComputedStyle(document.querySelector(".media-audio .media-seek")).getPropertyValue("--media-fill").trim(),
      tip: document.querySelector(".media-audio .media-seek__tip")?.textContent ?? "",
    }));
    assert(state.current > 5.2 && state.current < 6.8, "seek currentTime=" + state.current);
    assert(state.readout === "0:06", "seek readout=" + state.readout);
    // The fill tracks the played fraction. A click at the middle lands a hair
    // either side of 50% depending on the engine's thumb geometry
    // (WebKit: 49.8%), so compare with currentTime rather than a digit.
    const played = (state.current / state.duration) * 100;
    assert(/%$/.test(state.fill) && Math.abs(parseFloat(state.fill) - played) < 1, "seek fill=" + state.fill + " for " + played.toFixed(1) + "% played");
    assert(/0:0[56]/.test(state.tip), "hover time tooltip=" + state.tip);
  });

  // Volume lives in a popover on the speaker button.
  await page.locator(".media-audio .media-volume__mute").hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".media-audio .media-volume__pop")).visibility === "visible", null, { timeout: 3000 });
  const vol = await page.locator(".media-audio .media-volume__slider").boundingBox();
  await page.mouse.click(vol.x + vol.width * 0.25, vol.y + vol.height / 2);
  await until(async () => {
    const state = await mediaState(page, audio);
    const level = await page.locator(".media-audio .media-volume__level").innerText();
    assert(state.volume > 0.15 && state.volume < 0.35 && !state.muted, "volume=" + JSON.stringify(state));
    assert(/^2\d%$/.test(level), "volume readout=" + level);
  });
  const fills = await page.evaluate(() => [".media-audio .media-seek__input", ".media-audio .media-volume__slider"].map((sel) => getComputedStyle(document.querySelector(sel)).backgroundImage.match(/rgb\([^)]*\)/)?.[0]));
  assert(fills[0] && fills[0] === fills[1], "seek and volume use different accents: " + JSON.stringify(fills));

  await page.locator(".media-audio .media-volume__mute").click();
  await until(async () => {
    assert((await mediaState(page, audio)).muted === true, "mute did not mute");
    assert((await page.locator(".media-audio .media-volume__mute").getAttribute("aria-label")) === "取消静音", "mute label");
    assert((await page.locator(".media-audio .media-volume__level").innerText()) === "0%", "muted readout");
  });
  await page.locator(".media-audio .media-volume__mute").click();
  await until(async () => {
    const state = await mediaState(page, audio);
    assert(!state.muted && state.volume > 0.15, "unmute state=" + JSON.stringify(state));
  });
  await page.mouse.move(4, 4);
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".media-audio .media-volume__pop")).visibility === "hidden", null, { timeout: 3000 });

  await setTime(page, audio, 3);
  await page.locator(".media-audio__forward").click();
  await until(async () => assert(Math.abs((await mediaState(page, audio)).currentTime - 12) < 0.3, "forward 15 did not clamp to the end"));
  await setTime(page, audio, 9);
  await page.locator(".media-audio__back").click();
  await until(async () => assert((await mediaState(page, audio)).currentTime < 0.1, "back 15 did not clamp to the start"));
  assert((await page.locator(".media-audio__back").getAttribute("aria-label")) === "后退 15 秒", "back label");

  await openSpeedMenu(page, ".media-audio");
  await pickSpeed(page, "1.25×");
  await until(async () => assert(Math.abs((await mediaState(page, audio)).rate - 1.25) < 0.01, "audio rate"));
  assert((await page.locator(".media-audio .media-speed").getAttribute("aria-label")) === "播放速度 1.25×", "speed aria-label");

  await page.locator(".media-audio__loop").click();
  assert((await mediaState(page, audio)).loop === true, "loop did not turn on");
  assert((await page.locator(".media-audio__loop").getAttribute("aria-pressed")) === "true", "loop aria-pressed");
  await page.locator(".media-audio__loop").click();
  assert((await mediaState(page, audio)).loop === false, "loop did not turn off");
});

await step("audio: keyboard on the focused player (Space, arrows, Shift, M), never while typing", async () => {
  const audio = "audio.media-audio__el";
  // Keyboard: focus-visible ring + Space on the play button (a real Tab user).
  await page.locator(".media-audio__play").focus();
  // WebKit's Tab skips buttons (macOS "Keyboard navigation" off); Option+Tab
  // is how a keyboard user reaches them there.
  await page.keyboard.press(isWebKit ? "Alt+Tab" : "Tab");
  await page.keyboard.press(isWebKit ? "Alt+Shift+Tab" : "Shift+Tab");
  const focusRing = await page.evaluate(() => {
    const style = getComputedStyle(document.querySelector(".media-audio__play"));
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  assert(focusRing.outlineStyle === "solid" && parseFloat(focusRing.outlineWidth) >= 2, "play focus ring missing: " + JSON.stringify(focusRing));
  await page.keyboard.press("Space");
  await waitPaused(page, false);
  await page.keyboard.press("Space");
  await waitPaused(page, true);

  // A click on the record focuses the player; shortcuts then work anywhere in it.
  const disc = await page.locator(".vinyl").boundingBox();
  await page.mouse.click(disc.x + disc.width * 0.2, disc.y + disc.height * 0.5);
  assert(await page.evaluate(() => document.activeElement?.classList.contains("media-audio")), "record click did not focus the player");
  await page.keyboard.press("Space");
  await waitPaused(page, false);
  await page.keyboard.press("Space");
  await waitPaused(page, true);
  await setTime(page, audio, 2);
  await page.keyboard.press("ArrowRight");
  await until(async () => assert(Math.abs((await mediaState(page, audio)).currentTime - 7) < 0.3, "ArrowRight did not skip 5s"));
  await page.keyboard.press("Shift+ArrowLeft");
  await until(async () => assert((await mediaState(page, audio)).currentTime < 0.1, "Shift+ArrowLeft did not skip 15s back"));
  await page.keyboard.press("Shift+ArrowRight");
  await until(async () => assert((await mediaState(page, audio)).currentTime > 11.7, "Shift+ArrowRight did not skip 15s"));
  await page.keyboard.press("m");
  await until(async () => assert((await mediaState(page, audio)).muted === true, "M did not mute"));
  await page.keyboard.press("m");
  await until(async () => assert((await mediaState(page, audio)).muted === false, "M did not unmute"));

  // The seek bar keeps its own arrows (5s, Shift 15s).
  await setTime(page, audio, 1);
  await page.locator(".media-audio .media-seek__input").focus();
  await page.keyboard.press("ArrowRight");
  await until(async () => assert(Math.abs((await mediaState(page, audio)).currentTime - 6) < 0.3, "seek ArrowRight"));

  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "e2e-typing";
    document.body.append(input);
    input.focus();
  });
  await page.keyboard.press("Space");
  await page.keyboard.press("m");
  await frames(page, 3);
  const typed = await mediaState(page, audio);
  assert(typed.paused && !typed.muted, "typing elsewhere controlled the audio: " + JSON.stringify(typed));
  await page.evaluate(() => document.getElementById("e2e-typing")?.remove());

  await setTime(page, audio, 6);
  await frames(page);
  await page.mouse.move(4, 4);
  await frames(page);
  await shot(page, { path: shots + "/audio-ink.png" });
});

await step("audio paper theme: English copy and paper tokens at 2x", async () => {
  await openScene(page, "scene=audio&theme=paper&lang=en");
  await waitState(page, "ready");
  const copy = await page.evaluate(() => ({
    title: document.querySelector(".media-audio__title")?.textContent ?? "",
    play: document.querySelector(".media-audio__play")?.getAttribute("aria-label") ?? "",
    back: document.querySelector(".media-audio__back")?.getAttribute("aria-label") ?? "",
    speed: document.querySelector(".media-audio .media-speed")?.getAttribute("aria-label") ?? "",
    loop: document.querySelector(".media-audio__loop")?.getAttribute("aria-label") ?? "",
    group: document.querySelector(".media-audio")?.getAttribute("aria-label") ?? "",
    background: getComputedStyle(document.querySelector(".media-root")).backgroundColor,
  }));
  assert(copy.title === "ambient", "title=" + copy.title);
  assert(copy.play === "Play" && copy.back === "Back 15 seconds" && copy.speed === "Playback speed 1×" && copy.loop === "Loop", "copy=" + JSON.stringify(copy));
  assert(copy.group === "Audio player", "player group label=" + copy.group);
  assert(copy.background === "rgb(244, 239, 230)", "paper background=" + copy.background);
  await shot(page, { path: shots + "/audio-paper.png" });
});

await step("blob URL is revoked when the viewer unmounts", async () => {
  const objectUrl = await page.evaluate(() => document.querySelector("audio")?.src ?? "");
  assert(objectUrl.startsWith("blob:"), "no blob URL to revoke");
  await page.keyboard.press("Meta+w");
  await page.waitForFunction(() => !document.querySelector(".media-root"), null, { timeout: 10000 });

  // Fetching the revoked URL is the assertion; Chromium (ERR_FILE_NOT_FOUND) and
  // WebKit (WebKitBlobResource error 1) log the expected miss as a resource
  // error, so move only that entry to the expected bucket.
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
    if (entry.type === "console" && /ERR_FILE_NOT_FOUND|WebKitBlobResource|blob:/i.test(entry.text)) expectedConsoleErrors.push(entry);
    else consoleErrors.push(entry);
  }
});

await step("audio: embedded ID3 title and artist replace the file name", async () => {
  const tagged = await context.newPage();
  watch(tagged, consoleErrors);
  try {
    const text = (id, value) => {
      const body = Buffer.concat([Buffer.from([3]), Buffer.from(value, "utf8")]);
      const size = body.length;
      const syncsafe = [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f];
      return Buffer.concat([Buffer.from(id, "latin1"), Buffer.from(syncsafe), Buffer.from([0, 0]), body]);
    };
    await tagged.route("**/demo/ambient.mp3", async (route) => {
      const response = await route.fetch();
      const original = Buffer.from(await response.body());
      // Replace the fixture's encoder-only tag with a v2.4 tag carrying text frames.
      const oldSize = (original[6] << 21) | (original[7] << 14) | (original[8] << 7) | original[9];
      const frames = Buffer.concat([text("TIT2", "Night Walk"), text("TPE1", "Lume Ensemble"), text("TALB", "Rooms"), Buffer.alloc(16)]);
      const n = frames.length;
      const header = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, (n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
      await route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.concat([header, frames, original.subarray(10 + oldSize)]) });
    });
    await openScene(tagged, "scene=audio&theme=ink&lang=en");
    await waitState(tagged, "ready");
    let heading;
    await until(async () => {
      heading = await tagged.evaluate(() => ({
        title: document.querySelector(".media-audio__title")?.textContent ?? "",
        tip: document.querySelector(".media-audio__title")?.getAttribute("title") ?? "",
        byline: document.querySelector(".media-audio__byline")?.textContent ?? "",
      }));
      assert(heading.title === "Night Walk", "tag title=" + JSON.stringify(heading));
    });
    assert(heading.byline === "Lume Ensemble · Rooms", "byline=" + heading.byline);
    assert(heading.tip.includes("Night Walk") && heading.tip.includes("ambient.mp3"), "title tooltip=" + heading.tip);
    assert(Math.abs((await mediaState(tagged, "audio.media-audio__el")).duration - 12) < 0.4, "retagged mp3 no longer decodes");
    await shot(tagged, { path: shots + "/audio-tagged.png" });
  } finally {
    await tagged.close();
  }
});

await step("audio stays usable at 980x620 without overflow, transport in view", async () => {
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
      if (!root) return false;
      // Same rule as AudioPlayer: the padding box minus the regular padding.
      const width = root.clientWidth - 2 * Math.min(32, Math.max(16, window.innerWidth * 0.024));
      return (root.getAttribute("data-compact") === "true") === (width < 620);
    }, null, { timeout: 3000 });
    const layout = await smallPage.evaluate(() => {
      const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
      const stage = document.querySelector(".media-stage");
      const art = rect(".media-audio__art");
      const panel = rect(".media-audio__panel");
      const seek = rect(".media-audio .media-seek__input");
      const play = rect(".media-audio__play");
      const volume = rect(".media-audio .media-volume__mute");
      const stageBox = stage?.getBoundingClientRect();
      return {
        compact: document.querySelector(".media-audio")?.getAttribute("data-compact"),
        art: art ? { w: art.width, h: art.height } : null,
        panel: panel ? { w: panel.width, left: panel.left, right: panel.right } : null,
        seek: seek ? { w: seek.width } : null,
        play: play ? { w: play.width, bottom: play.bottom } : null,
        volumeRight: volume?.right ?? 0,
        stageBox: stageBox ? { left: stageBox.left, right: stageBox.right, bottom: stageBox.bottom } : null,
        docScrollWidth: document.documentElement.scrollWidth,
        stage: stage ? { scrollW: stage.scrollWidth, clientW: stage.clientWidth } : null,
      };
    });
    const stageWidth = layout.stage?.clientW ?? 0;
    assert(layout.art && layout.art.w >= Math.max(200, stageWidth * 0.45) && layout.art.w <= 302, "record width at 980=" + JSON.stringify(layout.art) + " stage=" + stageWidth);
    assert(Math.abs(layout.art.w - layout.art.h) < 1, "record is not circular at 980");
    assert(layout.panel && layout.panel.w >= 300, "panel too narrow at 980: " + JSON.stringify(layout.panel));
    assert(layout.seek && layout.seek.w >= 180, "seek bar too narrow at 980: " + JSON.stringify(layout.seek));
    assert(layout.play && layout.play.w >= 44 && layout.play.bottom <= layout.stageBox.bottom, "transport below the fold at 980: " + JSON.stringify(layout));
    assert(layout.volumeRight <= layout.stageBox.right, "volume button clipped at 980");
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

await step("video bar follows reduced motion: instant show and hide", async () => {
  const reducedContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: "reduce" });
  const reducedPage = await reducedContext.newPage();
  watch(reducedPage, consoleErrors);
  try {
    await openScene(reducedPage, "scene=video&theme=ink&lang=zh");
    await waitState(reducedPage, "ready");
    const durations = await reducedPage.evaluate(() =>
      [".media-player__chrome", ".media-audio, .media-volume__pop"].map((sel) => {
        const el = document.querySelector(sel);
        return el ? getComputedStyle(el).transitionDuration : "0s";
      }),
    );
    assert(durations.every((value) => value.split(",").every((part) => parseFloat(part) === 0)), "transitions under reduced motion: " + JSON.stringify(durations));
  } finally {
    await reducedContext.close();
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
