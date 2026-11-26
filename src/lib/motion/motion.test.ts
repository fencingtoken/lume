import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EASE, MOTION } from "./timing";
import { flip, measureFlip } from "./flip";
import { playPresence, waitForAnimations } from "./presence";
import { installMotionPause, isMotionPaused, MOTION_PAUSED_ATTR, setMotionPaused } from "./pause";
import { prefersReducedMotion } from "./reducedMotion";
import { asElement, FakeAnimation, FakeElement } from "./fakeDom.test-util";

const tokens = fs.readFileSync("src/styles/tokens.css", "utf8");
function token(name: string): string | null {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(tokens)?.[1].trim() ?? null;
}
function ms(value: string): number {
  return value.endsWith("ms") ? Number(value.slice(0, -2)) : Number(value.slice(0, -1)) * 1000;
}

test("MOTION and EASE mirror the --motion-* tokens", () => {
  const pairs: Array<[number, string]> = [
    [MOTION.fast, "motion-fast"], [MOTION.base, "motion-base"], [MOTION.slow, "motion-slow"],
    [MOTION.treeSlide, "motion-tree-slide"], [MOTION.treeEnter, "motion-tree-enter"],
    [MOTION.treeEnterStep, "motion-tree-enter-step"], [MOTION.treeLeave, "motion-tree-leave"],
    [MOTION.treeLeaveStep, "motion-tree-leave-step"], [MOTION.staggerStep, "motion-stagger-step"],
  ];
  for (const [value, name] of pairs) assert.equal(ms(token(name) ?? "NaNms"), value, name);
  assert.equal(Number(token("motion-stagger-cap")), MOTION.staggerCap);
  // Every other MOTION key with a --motion-<kebab-key> token must match it
  // (tabSlide -> --motion-tab-slide, changeWash -> --motion-change-wash, ...).
  for (const [key, value] of Object.entries(MOTION)) {
    const css = token("motion-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()));
    if (css && /m?s$/.test(css)) assert.equal(ms(css), value, key);
  }
  for (const [name, curve] of Object.entries(EASE)) assert.equal(token(`motion-ease-${name}`), curve, name);
});

test("reduced motion is off without a DOM", () => {
  assert.equal(prefersReducedMotion(), false);
});

test("flip slides moved elements from their old box and skips the rest", () => {
  const moved = new FakeElement();
  const still = new FakeElement();
  const fresh = new FakeElement();
  moved.rect.top = 100;
  const before = measureFlip([asElement(moved), asElement(still)]);
  moved.rect.top = 40;
  const started = flip([asElement(moved), asElement(still), asElement(fresh)], before, { reduced: false });
  assert.equal(started.length, 1);
  const animation = moved.animations[0];
  assert.deepEqual(animation.keyframes, [{ translate: "0px 60px" }, { translate: "0px 0px" }]);
  assert.equal(animation.options.duration, MOTION.base);
  assert.equal(animation.options.easing, EASE.emphasized);
  assert.equal(still.animations.length, 0);
  assert.equal(fresh.animations.length, 0);
});

test("flip cancels the previous same-id flip and does nothing when reduced", () => {
  const row = new FakeElement();
  row.rect.top = 0;
  let before = measureFlip([asElement(row)]);
  row.rect.top = 30;
  flip([asElement(row)], before, { reduced: false, id: "t" });
  const first = row.animations[0];
  before = measureFlip([asElement(row)]);
  row.rect.top = 0;
  flip([asElement(row)], before, { reduced: true, id: "t" });
  assert.equal(first.playState, "idle");
  assert.equal(row.animations.length, 1);
});

test("flip can animate size with scale", () => {
  const box = new FakeElement();
  const before = measureFlip([asElement(box)]);
  box.rect.width = 200;
  flip([asElement(box)], before, { reduced: false, scale: true });
  assert.equal(box.animations[0].keyframes[0].scale, "0.5 1");
});

test("waitForAnimations: none, finished, aborted, and loops are ignored", async () => {
  const idle = new FakeElement();
  assert.equal(await waitForAnimations(asElement(idle)), "none");

  const loop = new FakeElement();
  loop.animations.push(new FakeAnimation([], { duration: 800 }, Infinity));
  assert.equal(await waitForAnimations(asElement(loop)), "none");

  const exiting = new FakeElement();
  const exit = exiting.animate([], { duration: 120 });
  const pending = waitForAnimations(asElement(exiting));
  exit.finish();
  assert.equal(await pending, "finished");

  const reopened = new FakeElement();
  reopened.animate([], { duration: 120 });
  const controller = new AbortController();
  const waiting = waitForAnimations(asElement(reopened), { signal: controller.signal });
  controller.abort();
  assert.equal(await waiting, "aborted");
});

test("waitForAnimations falls back when finish never comes, and a cancel ends the wait", async () => {
  const stuck = new FakeElement();
  stuck.animate([], { duration: 1 }).playState = "paused";
  const started = Date.now();
  assert.equal(await waitForAnimations(asElement(stuck), { timeoutMs: 20 }), "timeout");
  assert.ok(Date.now() - started >= 15);

  const cancelled = new FakeElement();
  const animation = cancelled.animate([], { duration: 5000 });
  const pending = waitForAnimations(asElement(cancelled));
  animation.cancel();
  assert.equal(await pending, "finished");
});

test("playPresence reverses the same animation at the faster exit rate", () => {
  const panel = new FakeElement();
  const enter = playPresence(asElement(panel), [{ opacity: 0 }, { opacity: 1 }], true, { duration: 180, reduced: false });
  assert.ok(enter);
  assert.equal(enter.playbackRate, 1);
  enter.currentTime = 90;
  const exit = playPresence(asElement(panel), [], false, { duration: 180, exitDuration: 120, reduced: false });
  assert.equal(exit, enter);
  assert.equal(exit!.currentTime, 90, "turns around from where it is");
  assert.equal(exit!.playbackRate, -1.5);
  assert.equal(panel.animations.length, 1);
});

test("playPresence: a fresh exit starts at the end; reduced motion returns null", () => {
  const panel = new FakeElement();
  const exit = playPresence(asElement(panel), [{ opacity: 0 }, { opacity: 1 }], false, { duration: 150, reduced: false });
  assert.equal(exit!.currentTime, 150);
  assert.equal(exit!.playbackRate, -1.5);
  assert.equal(playPresence(asElement(panel), [], true, { duration: 150, reduced: true }), null);
  assert.equal(exit!.playState, "idle");
});

test("pause attribute follows hidden containers and document visibility", () => {
  const layer = new FakeElement();
  const child = new FakeElement();
  child.parent = layer;
  setMotionPaused(asElement(layer), true);
  assert.equal(isMotionPaused(asElement(child)), true);
  setMotionPaused(asElement(layer), false);
  assert.equal(isMotionPaused(asElement(child)), false);

  const root = new FakeElement();
  const listeners: Array<() => void> = [];
  const doc = {
    visibilityState: "visible",
    documentElement: root,
    addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
    removeEventListener: () => undefined,
  };
  const cleanup = installMotionPause(doc as unknown as Document);
  assert.equal(installMotionPause(doc as unknown as Document), cleanup, "idempotent");
  assert.equal(root.getAttribute(MOTION_PAUSED_ATTR), null);
  doc.visibilityState = "hidden";
  listeners.forEach((listener) => listener());
  assert.equal(root.getAttribute(MOTION_PAUSED_ATTR), "true");
  cleanup();
  assert.equal(root.getAttribute(MOTION_PAUSED_ATTR), null);
});
test("motion guard flags literal durations and curves, not tokens or zero", async () => {
  const guardPath: string = new URL("../../../scripts/check-motion.mjs", import.meta.url).href;
  const guard = await import(guardPath);
  const css = `.a { transition: opacity 120ms var(--ease), transform var(--motion-fast); }
/* animation: x 9s; */
.b { animation: spin var(--motion-loop-spin) linear infinite; animation-delay: 0ms; }
.c { transition-timing-function: cubic-bezier(0, 0, 1, 1); animation-delay: calc(2 * 1.5s); }
.d { transition: none; animation-name: lm-x2s; }`;
  const found = guard.motionDeclarations(css).map((decl: { line: number; property: string; value: string }) => [decl.line, decl.property, guard.literalsIn(decl.value)]);
  assert.deepEqual(
    found.filter((entry: [number, string, string[]]) => entry[2].length > 0),
    [
      [1, "transition", ["120ms"]],
      [4, "transition-timing-function", ["cubic-bezier()"]],
      [4, "animation-delay", ["1.5s"]],
    ],
  );
});