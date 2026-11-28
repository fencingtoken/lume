import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_INTERVAL_MS,
  buttonVisible,
  checkDue,
  compareVersions,
  errorKind,
  percentOf,
  reduceUpdate,
  releaseUrl,
  shouldOffer,
  truncateNotes,
  type UpdatePhase,
} from "./policy";

const info = { version: "0.2.0", currentVersion: "0.1.0", date: "2026-12-01T00:00:00Z", notes: "- fix" };

test("versions compare numerically, pre-releases before releases", () => {
  assert.equal(compareVersions("0.2.0", "0.1.0"), 1);
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(compareVersions("1.0", "1.0.1"), -1);
});

test("an update is offered when newer and not skipped; a manual check ignores the skip", () => {
  assert.equal(shouldOffer(info, "", false), true);
  assert.equal(shouldOffer(null, "", false), false);
  assert.equal(shouldOffer({ ...info, version: "0.1.0" }, "", true), false);
  assert.equal(shouldOffer(info, "0.2.0", false), false);
  assert.equal(shouldOffer(info, "0.2.0", true), true);
  // Skipping 0.2.0 does not hide 0.3.0.
  assert.equal(shouldOffer({ ...info, version: "0.3.0" }, "0.2.0", false), true);
});

test("checks are due every 6 hours, after a failure too, and after the clock moved back", () => {
  const start = 1_000_000;
  assert.equal(checkDue(start, null), true);
  assert.equal(checkDue(start + 1000, start), false);
  assert.equal(checkDue(start + CHECK_INTERVAL_MS - 1, start), false);
  assert.equal(checkDue(start + CHECK_INTERVAL_MS, start), true);
  // Woke up a day later.
  assert.equal(checkDue(start + 24 * CHECK_INTERVAL_MS, start), true);
  assert.equal(checkDue(start - 5000, start), true);
});

test("long notes are cut at a line break and fences stay closed", () => {
  assert.deepEqual(truncateNotes("  short  "), { text: "short", truncated: false });
  const lines = Array.from({ length: 200 }, (_, i) => "- item " + i).join("\n");
  const cut = truncateNotes(lines, 300);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length < 320);
  assert.ok(cut.text.endsWith("…"));
  assert.ok(!cut.text.includes("- item 1\n- item 10\n- item 100"));
  const fenced = "intro\n```\n" + "code line\n".repeat(80);
  const fencedCut = truncateNotes(fenced, 200);
  assert.equal((fencedCut.text.match(/```/g) ?? []).length % 2, 0);
});

test("tagged errors map to the popover's explanations", () => {
  assert.equal(errorKind("NETWORK: error sending request"), "network");
  assert.equal(errorKind("SIGNATURE: bad"), "signature");
  assert.equal(errorKind("NOT_WRITABLE: Read-only file system"), "notWritable");
  assert.equal(errorKind("NOT_WRITABLE: x", "dmg"), "notWritableDmg");
  assert.equal(errorKind("UPDATE: strange"), "other");
  assert.equal(errorKind("plain text"), "other");
});

test("percent and release links", () => {
  assert.equal(percentOf(42, 100), 42);
  assert.equal(percentOf(1, 3), 33);
  assert.equal(percentOf(5, null), null);
  assert.equal(percentOf(200, 100), 100);
  assert.equal(releaseUrl("0.2.0"), "https://github.com/fencingtoken/lume/releases/tag/v0.2.0");
});

test("state machine: offer, later, skip, download, cancel, install, restart cancelled", () => {
  const idle: UpdatePhase = { kind: "idle" };
  let phase = reduceUpdate(idle, { type: "checked", info, skipped: "", manual: false });
  assert.equal(phase.kind, "available");
  assert.equal(buttonVisible(phase), true);

  const later = reduceUpdate(phase, { type: "later" });
  assert.equal(buttonVisible(later), false);
  // The next check shows it again.
  assert.equal(buttonVisible(reduceUpdate(later, { type: "checked", info, skipped: "", manual: false })), true);

  assert.equal(reduceUpdate(phase, { type: "skip" }).kind, "idle");
  assert.equal(reduceUpdate(idle, { type: "checked", info, skipped: "0.2.0", manual: false }).kind, "idle");

  phase = reduceUpdate(phase, { type: "start" });
  assert.equal(phase.kind, "downloading");
  phase = reduceUpdate(phase, { type: "progress", downloaded: 42, total: 100 });
  assert.deepEqual(phase.kind === "downloading" && [phase.downloaded, phase.total], [42, 100]);
  // A check during a download never interrupts it.
  assert.equal(reduceUpdate(phase, { type: "checked", info: null, skipped: "", manual: true }).kind, "downloading");
  assert.equal(reduceUpdate(phase, { type: "cancel" }).kind, "available");

  const failed = reduceUpdate(phase, { type: "failed", error: "network", message: "NETWORK: x" });
  assert.equal(failed.kind, "error");
  assert.equal(reduceUpdate(failed, { type: "start" }).kind, "downloading");

  phase = reduceUpdate(phase, { type: "downloaded" });
  assert.equal(phase.kind, "installing");
  phase = reduceUpdate(phase, { type: "installed" });
  assert.equal(phase.kind, "ready");
  phase = reduceUpdate(phase, { type: "restartCancelled" });
  assert.deepEqual(phase.kind === "ready" && phase.restartCancelled, true);
  // Later / skip do nothing once installed.
  assert.equal(reduceUpdate(phase, { type: "later" }).kind, "ready");
  assert.equal(reduceUpdate(phase, { type: "skip" }).kind, "ready");
});
