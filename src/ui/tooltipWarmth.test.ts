import { test } from "node:test";
import assert from "node:assert/strict";
import { createTipWarmth, installCssTipWarmth } from "./tooltipWarmth";

/** Manual clock and timers so the warm window is checked without waiting. */
function harness(warmMs = 300) {
  let now = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextId = 1;
  const changes: boolean[] = [];
  const warmth = createTipWarmth({
    warmMs,
    clock: () => now,
    onChange: (warm) => changes.push(warm),
    setTimer: (run, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id) => timers.delete(id as number),
  });
  const advance = (ms: number) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) {
        timers.delete(id);
        timer.run();
      }
    }
  };
  return { warmth, advance, changes, clock: () => now };
}

test("cold until a tip has been shown", () => {
  const { warmth } = harness();
  assert.equal(warmth.isWarm(), false);
});

test("warm while a tip is visible and for the window after it hides", () => {
  const { warmth, advance } = harness(300);
  warmth.shown();
  assert.equal(warmth.isWarm(), true);
  advance(2000);
  assert.equal(warmth.isWarm(), true, "a long-visible tip keeps the next one warm");
  warmth.hidden();
  advance(299);
  assert.equal(warmth.isWarm(), true, "inside the window");
  advance(1);
  assert.equal(warmth.isWarm(), false, "the window has passed");
});

test("hide before show of the next keeps the chain warm (adjacent icons)", () => {
  const { warmth, advance } = harness(300);
  warmth.shown();
  warmth.hidden();
  advance(120);
  assert.equal(warmth.isWarm(), true);
  warmth.shown();
  advance(500);
  warmth.hidden();
  advance(100);
  assert.equal(warmth.isWarm(), true);
});

test("onChange reports warm on show and cold once the window ends", () => {
  const { warmth, advance, changes } = harness(300);
  warmth.shown();
  warmth.hidden();
  advance(300);
  assert.deepEqual(changes, [true, true, false]);
});

test("extra hides never drive the visible count below zero", () => {
  const { warmth, advance } = harness(300);
  warmth.hidden();
  warmth.hidden();
  advance(400);
  warmth.shown();
  warmth.hidden();
  advance(400);
  assert.equal(warmth.isWarm(), false);
});

class FakeTipElement {
  readonly tip: boolean;
  readonly parent: FakeTipElement | null;
  constructor(tip: boolean, parent: FakeTipElement | null = null) {
    this.tip = tip;
    this.parent = parent;
  }
  closest(selector: string): FakeTipElement | null {
    assert.equal(selector, "[data-tip]");
    if (this.tip) return this;
    return this.parent?.closest(selector) ?? null;
  }
}

test("CSS tips: leaving one shown past the delay warms the next", () => {
  const { warmth, advance, clock } = harness(300);
  let listener: ((event: Event) => void) | null = null;
  const doc = {
    addEventListener: (_type: string, fn: (event: Event) => void) => (listener = fn),
    removeEventListener: () => (listener = null),
  } as unknown as Document;
  // closest() and instanceof Element: run with a minimal Element global.
  const g = globalThis as { Element?: unknown };
  const savedElement = g.Element;
  g.Element = FakeTipElement;
  try {
    const uninstall = installCssTipWarmth(doc, warmth, 360, clock);
    const a = new FakeTipElement(true);
    const b = new FakeTipElement(true);
    const over = (target: unknown) => listener?.({ target } as unknown as Event);

    over(a);
    advance(100);
    over(b);
    assert.equal(warmth.isWarm(), false, "a was left before its tip appeared");

    advance(400);
    over(new FakeTipElement(false));
    assert.equal(warmth.isWarm(), true, "b's tip was on screen, leaving it opens the window");
    advance(400);
    assert.equal(warmth.isWarm(), false);
    uninstall();
    assert.equal(listener, null);
  } finally {
    g.Element = savedElement;
  }
});
