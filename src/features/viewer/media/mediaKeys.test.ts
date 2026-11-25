import assert from "node:assert/strict";
import test from "node:test";
import { clock, displayTitle, focusKindOf, mediaKeyAction, rateLabel, type KeyInput } from "./mediaKeys";

const key = (k: string, extra: Partial<KeyInput> = {}): KeyInput => ({
  key: k,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...extra,
});

test("space toggles, except on a focused button or while typing", () => {
  assert.deepEqual(mediaKeyAction(key(" "), "other", "audio"), { type: "toggle" });
  assert.equal(mediaKeyAction(key(" "), "button", "audio"), null);
  assert.equal(mediaKeyAction(key(" "), "typing", "video"), null);
});

test("arrows nudge 5s, shift jumps 15s, a focused range keeps its arrows", () => {
  assert.deepEqual(mediaKeyAction(key("ArrowRight"), "other", "audio"), { type: "skip", seconds: 5 });
  assert.deepEqual(mediaKeyAction(key("ArrowLeft", { shiftKey: true }), "button", "audio"), { type: "skip", seconds: -15 });
  assert.equal(mediaKeyAction(key("ArrowLeft"), "range", "audio"), null);
  assert.deepEqual(mediaKeyAction(key("ArrowUp"), "other", "video"), { type: "volume", delta: 0.05 });
});

test("modifier chords belong to the app", () => {
  assert.equal(mediaKeyAction(key("m", { metaKey: true }), "other", "audio"), null);
  assert.equal(mediaKeyAction(key("ArrowRight", { altKey: true }), "other", "video"), null);
});

test("video-only letters", () => {
  assert.deepEqual(mediaKeyAction(key("M"), "other", "audio"), { type: "mute" });
  assert.equal(mediaKeyAction(key("f"), "other", "audio"), null);
  assert.deepEqual(mediaKeyAction(key("f"), "other", "video"), { type: "fullscreen" });
  assert.deepEqual(mediaKeyAction(key("k"), "button", "video"), { type: "toggle" });
  assert.deepEqual(mediaKeyAction(key("j"), "other", "video"), { type: "skip", seconds: -15 });
});

test("focus kinds", () => {
  const el = (tagName: string, attrs: Record<string, string> = {}) => ({
    tagName,
    isContentEditable: false,
    getAttribute: (name: string) => attrs[name] ?? null,
  });
  assert.equal(focusKindOf(el("INPUT") as unknown as EventTarget), "typing");
  assert.equal(focusKindOf(el("INPUT", { type: "range" }) as unknown as EventTarget), "range");
  assert.equal(focusKindOf(el("BUTTON") as unknown as EventTarget), "button");
  assert.equal(focusKindOf(el("DIV") as unknown as EventTarget), "other");
  assert.equal(focusKindOf(null), "other");
});

test("formatting", () => {
  assert.equal(clock(431.6), "7:11");
  assert.equal(clock(3725), "1:02:05");
  assert.equal(clock(Number.NaN), "0:00");
  assert.equal(rateLabel(1), "1×");
  assert.equal(rateLabel(1.25), "1.25×");
  assert.equal(displayTitle("20240518-1042-take-2.mp3"), "20240518-1042-take-2");
  assert.equal(displayTitle(".hidden"), ".hidden");
});
