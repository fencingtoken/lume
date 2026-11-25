import { test } from "node:test";
import assert from "node:assert/strict";
import { trackPointerDrag } from "./pointerDrag";

type Listener = (event: unknown) => void;

function installDom() {
  const listeners = new Map<string, Set<Listener>>();
  const frames = new Map<number, () => void>();
  let nextFrame = 1;
  const body = { style: { cursor: "", userSelect: "" } };
  const globals = globalThis as { window?: unknown; document?: unknown };
  const previous = { window: globals.window, document: globals.document };
  globals.window = {
    addEventListener(type: string, listener: Listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener(type: string, listener: Listener) {
      listeners.get(type)?.delete(listener);
    },
    requestAnimationFrame(callback: () => void) {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  };
  globals.document = { body };
  return {
    body,
    dispatch(type: string, event: unknown = {}) {
      for (const listener of Array.from(listeners.get(type) ?? [])) listener(event);
    },
    runFrames() {
      const pending = Array.from(frames.values());
      frames.clear();
      for (const callback of pending) callback();
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
    restore() {
      globals.window = previous.window;
      globals.document = previous.document;
    },
  };
}

test("moves are coalesced to one callback per frame with the latest event", () => {
  const dom = installDom();
  try {
    const seen: number[] = [];
    trackPointerDrag({ cursor: "col-resize", onMove: (event) => seen.push(event.clientX), onEnd: () => undefined });
    assert.equal(dom.body.style.cursor, "col-resize");
    assert.equal(dom.body.style.userSelect, "none");
    dom.dispatch("pointermove", { clientX: 1 });
    dom.dispatch("pointermove", { clientX: 2 });
    dom.dispatch("pointermove", { clientX: 3 });
    assert.deepEqual(seen, []);
    dom.runFrames();
    assert.deepEqual(seen, [3]);
    dom.runFrames();
    assert.deepEqual(seen, [3]);
  } finally {
    dom.restore();
  }
});

test("release applies the pending move before committing, once", () => {
  const dom = installDom();
  try {
    const log: string[] = [];
    trackPointerDrag({
      cursor: "row-resize",
      onMove: (event) => log.push("move " + event.clientY),
      onEnd: () => log.push("end"),
    });
    dom.dispatch("pointermove", { clientY: 40 });
    dom.dispatch("pointerup");
    dom.dispatch("pointerup");
    dom.runFrames();
    assert.deepEqual(log, ["move 40", "end"]);
    assert.equal(dom.listenerCount(), 0);
    assert.equal(dom.body.style.cursor, "");
    assert.equal(dom.body.style.userSelect, "");
  } finally {
    dom.restore();
  }
});

test("pointercancel and window blur end the drag instead of leaving it stuck", () => {
  for (const type of ["pointercancel", "blur"]) {
    const dom = installDom();
    try {
      let ended = 0;
      trackPointerDrag({ cursor: "col-resize", onMove: () => undefined, onEnd: () => (ended += 1) });
      dom.dispatch(type);
      dom.dispatch("pointerup");
      assert.equal(ended, 1, type);
      assert.equal(dom.listenerCount(), 0, type);
    } finally {
      dom.restore();
    }
  }
});

test("the disposer cancels a drag without committing", () => {
  const dom = installDom();
  try {
    const log: string[] = [];
    const dispose = trackPointerDrag({
      cursor: "col-resize",
      onMove: () => log.push("move"),
      onEnd: () => log.push("end"),
    });
    dom.dispatch("pointermove", { clientX: 5 });
    dispose();
    dom.runFrames();
    dom.dispatch("pointerup");
    assert.deepEqual(log, []);
    assert.equal(dom.listenerCount(), 0);
    assert.equal(dom.body.style.cursor, "");
  } finally {
    dom.restore();
  }
});
