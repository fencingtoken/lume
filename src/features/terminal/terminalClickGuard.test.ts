import { test } from "node:test";
import assert from "node:assert/strict";
import { installTerminalClickGuard } from "./terminalClickGuard";

type Listener = (event: unknown) => void;

class FakeScope {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  count() {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

interface FakeElement {
  closest: (selector: string) => FakeElement | null;
}

function install() {
  const scope = new FakeScope();
  const screen: FakeElement = { closest: (selector) => (selector === ".xterm-screen" ? screen : null) };
  const gridChild: FakeElement = { closest: (selector) => (selector === ".xterm-screen" ? screen : null) };
  const host = { contains: (element: unknown) => element === gridChild };
  const dispose = installTerminalClickGuard(scope as unknown as EventTarget, host);
  const fire = (type: string, payload: Record<string, unknown>) => {
    const current: { stopped: boolean; stopPropagation: () => void; [key: string]: unknown } = {
      stopped: false,
      stopPropagation() {
        current.stopped = true;
      },
      ...payload,
    };
    for (const listener of scope.listeners.get(type) ?? []) listener(current);
    return current;
  };
  return { scope, dispose, fire, gridChild };
}

const LEFT_DOWN = (target: unknown, x = 100, y = 100) => ({ button: 0, buttons: 1, clientX: x, clientY: y, target });
const MOVE = (x: number, y: number) => ({ buttons: 1, clientX: x, clientY: y });

test("click jitter on the terminal grid is swallowed before xterm sees it", () => {
  const { fire, gridChild, dispose } = install();
  try {
    fire("mousedown", LEFT_DOWN(gridChild));
    assert.equal(fire("mousemove", MOVE(102, 103)).stopped, true);
    assert.equal(fire("mousemove", MOVE(101, 101)).stopped, true);
  } finally {
    dispose();
  }
});

test("a move past the slop passes through and ends the click", () => {
  const { fire, gridChild, dispose } = install();
  try {
    fire("mousedown", LEFT_DOWN(gridChild));
    assert.equal(fire("mousemove", MOVE(130, 100)).stopped, false);
    // A later move back inside the slop is part of the drag now.
    assert.equal(fire("mousemove", MOVE(101, 100)).stopped, false);
  } finally {
    dispose();
  }
});

test("the guard only applies to a left press on the grid", () => {
  const { fire, gridChild, dispose, scope } = install();
  const toolbar: FakeElement = { closest: () => null };
  try {
    fire("mousedown", LEFT_DOWN(toolbar));
    assert.equal(fire("mousemove", MOVE(101, 100)).stopped, false);
    fire("mousedown", { ...LEFT_DOWN(gridChild), button: 2, buttons: 2 });
    assert.equal(fire("mousemove", MOVE(101, 100)).stopped, false);
    fire("mousedown", LEFT_DOWN(gridChild));
    assert.equal(fire("mousemove", MOVE(101, 100)).stopped, true);
    assert.ok(scope.count() > 0);
  } finally {
    dispose();
  }
});

test("release or a buttonless move clears the press; dispose removes listeners", () => {
  const { fire, gridChild, dispose, scope } = install();
  try {
    fire("mousedown", LEFT_DOWN(gridChild));
    fire("mouseup", { buttons: 0 });
    assert.equal(fire("mousemove", MOVE(101, 100)).stopped, false);
    fire("mousedown", LEFT_DOWN(gridChild));
    assert.equal(fire("mousemove", { buttons: 0, clientX: 101, clientY: 100 }).stopped, false);
    assert.equal(fire("mousemove", MOVE(101, 100)).stopped, false);
  } finally {
    dispose();
  }
  assert.equal(scope.count(), 0);
});
