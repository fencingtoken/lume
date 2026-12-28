import { test } from "node:test";
import assert from "node:assert/strict";
import { runIdleBatches, type IdleBatchRunner } from "./idleQueue";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("idle batches run one task per slice, in order, then report done", async () => {
  const ran: string[] = [];
  let done = 0;
  const runner = runIdleBatches(
    [() => ran.push("a"), () => ran.push("b"), () => ran.push("c")],
    { delayMs: 5, gapMs: 10, idleTimeoutMs: 50, onDone: () => { done += 1; } },
  );
  assert.deepEqual(ran, []);
  await sleep(100);
  assert.deepEqual(ran, ["a", "b", "c"]);
  assert.equal(runner.started, 3);
  assert.equal(done, 1);
});

test("a pause defers the remaining tasks instead of overriding them", async () => {
  const ran: number[] = [];
  let runner: IdleBatchRunner | null = null;
  runner = runIdleBatches(
    [
      () => {
        ran.push(1);
        runner?.pause(60);
      },
      () => {
        ran.push(2);
      },
    ],
    { delayMs: 5, gapMs: 5 },
  );
  await sleep(30);
  assert.deepEqual(ran, [1]);
  await sleep(120);
  assert.deepEqual(ran, [1, 2]);
});

test("stopping cancels pending tasks and a missing canRun gate holds work", async () => {
  const ran: number[] = [];
  const runner = runIdleBatches([() => ran.push(1)], { delayMs: 30 });
  runner.stop();
  let allowed = false;
  runIdleBatches([() => ran.push(2)], { delayMs: 5, pausedRetryMs: 5, canRun: () => allowed });
  await sleep(30);
  assert.deepEqual(ran, []);
  allowed = true;
  await sleep(40);
  assert.deepEqual(ran, [2]);
});
