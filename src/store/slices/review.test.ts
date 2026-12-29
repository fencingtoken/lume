import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitStatusEntry } from "@/types";
import {
  REVIEW_MAX_PER_ROOT,
  REVIEW_MAX_ROOTS,
  capReviewMarks,
  changeTouches,
  diffFingerprint,
  findReviewTarget,
  normalizePersistedReview,
  reviewFiles,
  reviewProgress,
  serializeReview,
  type ReviewMarks,
  type ReviewTarget,
} from "./review";

const diff = (modified: string, status: "modified" | "added" = "modified") => ({
  original: "a\n",
  modified,
  binary: false,
  status,
});
const entry = (relPath: string, staged: boolean, status: GitStatusEntry["status"] = "modified"): GitStatusEntry => ({
  path: "/r/" + relPath,
  relPath,
  staged,
  status,
});

test("fingerprint is stable, 16 hex chars, and changes with any field", () => {
  const fp = diffFingerprint(diff("b\n"));
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(diffFingerprint(diff("b\n")), fp);
  assert.notEqual(diffFingerprint(diff("b\n\n")), fp, "an edit changes the fingerprint");
  assert.notEqual(diffFingerprint(diff("b\n", "added")), fp, "status is part of it");
  assert.notEqual(diffFingerprint({ ...diff("b\n"), binary: true }), fp);
  // Field boundaries matter: moving text between sides is a different diff.
  assert.notEqual(
    diffFingerprint({ original: "ab", modified: "c", binary: false, status: "modified" }),
    diffFingerprint({ original: "a", modified: "bc", binary: false, status: "modified" }),
  );
});

test("persisted marks: bad shapes and old formats are dropped, never thrown", () => {
  const good = { fp: "0123456789abcdef", at: 5 };
  for (const raw of [null, undefined, 3, "x", [], { roots: {} }, { version: 2, roots: {} }, { version: 1, roots: [] }]) {
    assert.deepEqual(normalizePersistedReview(raw), {});
  }
  const marks = normalizePersistedReview({
    version: 1,
    roots: {
      "/repo": {
        "src/a.ts": good,
        "../escape": good,
        "/abs": good,
        ".git/config": good,
        "src/bad-fp.ts": { fp: "zz", at: 1 },
        "src/bad-at.ts": { fp: good.fp, at: Number.NaN },
        "src/null.ts": null,
      },
      "/empty": {},
      "/array": [good],
    },
  });
  assert.deepEqual(marks, { "/repo": { "src/a.ts": good } });
  const throwing = { version: 1, get roots() { throw new Error("boom"); } };
  assert.deepEqual(normalizePersistedReview(throwing), {});
});

test("caps keep the newest marks per root and the newest roots", () => {
  const marks: ReviewMarks = {};
  const big: Record<string, { fp: string; at: number }> = {};
  for (let i = 0; i < REVIEW_MAX_PER_ROOT + 20; i += 1) big["f" + i] = { fp: "0123456789abcdef", at: i };
  marks["/big"] = big;
  for (let r = 0; r < REVIEW_MAX_ROOTS + 5; r += 1) marks["/root" + r] = { a: { fp: "0123456789abcdef", at: 10_000 + r } };
  const capped = capReviewMarks(marks);
  assert.equal(Object.keys(capped).length, REVIEW_MAX_ROOTS);
  assert.ok(!("/root0" in capped), "the oldest roots go first");
  // /big's newest mark (at = 519) is older than every /rootN, so it is dropped as a root.
  assert.ok(!("/big" in capped));
  const onlyBig = capReviewMarks({ "/big": big });
  assert.equal(Object.keys(onlyBig["/big"]).length, REVIEW_MAX_PER_ROOT);
  assert.ok(!("f0" in onlyBig["/big"]) && "f519" in onlyBig["/big"], "the oldest files go first");
  const serialized = serializeReview(marks);
  assert.equal(serialized.version, 1);
  assert.equal(Object.keys(serialized.roots).length, REVIEW_MAX_ROOTS);
});

test("review order follows the Changes sections and counts a file once", () => {
  const files = reviewFiles([
    entry("z.ts", false, "untracked"),
    entry("b.ts", false),
    entry("a.ts", true),
    entry("b.ts", true),
    entry("c.ts", false, "conflicted"),
  ]);
  assert.deepEqual(files.map((file) => file.relPath), ["a.ts", "b.ts", "z.ts", "c.ts"]);
  const progress = reviewProgress(files, { "a.ts": { fp: "0123456789abcdef", at: 1 } }, { "b.ts": true });
  assert.deepEqual(progress, { total: 4, viewed: 1, stale: 1 });
});

test("stepping walks forward / back, wraps, and can skip viewed files", () => {
  const list: ReviewTarget[] = ["a", "b", "c"].map((name) => ({
    rootPath: "/r",
    file: { relPath: name, path: "/r/" + name, status: "modified" },
  }));
  const none: ReviewMarks = {};
  assert.equal(findReviewTarget(list, null, 1, none, false)?.file.relPath, "a");
  assert.equal(findReviewTarget(list, null, -1, none, false)?.file.relPath, "c");
  assert.equal(findReviewTarget(list, { rootPath: "/r", relPath: "c" }, 1, none, false)?.file.relPath, "a");
  assert.equal(findReviewTarget(list, { rootPath: "/r", relPath: "a" }, -1, none, false)?.file.relPath, "c");
  const viewed: ReviewMarks = { "/r": { b: { fp: "0123456789abcdef", at: 1 } } };
  assert.equal(findReviewTarget(list, { rootPath: "/r", relPath: "a" }, 1, viewed, true)?.file.relPath, "c");
  const all: ReviewMarks = { "/r": { a: { fp: "0123456789abcdef", at: 1 }, b: { fp: "0123456789abcdef", at: 1 }, c: { fp: "0123456789abcdef", at: 1 } } };
  assert.equal(findReviewTarget(list, { rootPath: "/r", relPath: "a" }, 1, all, true), null);
  assert.equal(findReviewTarget([], null, 1, none, false), null);
});

test("fs change paths match relative, absolute and directory events", () => {
  assert.ok(changeTouches("src/a.ts", "src/a.ts", "/repo"));
  assert.ok(changeTouches("/repo/src/a.ts", "src/a.ts", "/repo"));
  assert.ok(changeTouches("/repo/src", "src/a.ts", "/repo"));
  assert.ok(changeTouches("src/", "src/a.ts", "/repo"));
  assert.ok(!changeTouches("/repo/src/b.ts", "src/a.ts", "/repo"));
  assert.ok(!changeTouches("/repo/srcx", "src/a.ts", "/repo"));
});

// --- slice behaviour: mark, stage-proof fingerprint, changed after viewing ---
import { createReviewSlice, setReviewDiffReader } from "./review";
import type { AppState } from "@/store/appState";

const timers: ReturnType<typeof setTimeout>[] = [];
(globalThis as { window?: unknown }).window ??= {
  setTimeout: (fn: () => void, ms: number) => {
    const timer = setTimeout(() => undefined, ms);
    timers.push(timer);
    void fn;
    return timer;
  },
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
};
test.after(() => {
  timers.forEach((timer) => clearTimeout(timer));
  setReviewDiffReader(null);
});

function reviewStore() {
  let state = {} as AppState;
  const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  };
  const get = () => state;
  state = { ...state, ...createReviewSlice(set as never, get as never, {} as never) };
  return { get };
}

test("a mark survives an unchanged diff and turns stale when the file changes", async () => {
  const disk: Record<string, string> = { "a.ts": "one\n", "b.ts": "two\n" };
  setReviewDiffReader(async (_root, rel) => ({
    path: "/r/" + rel,
    oldPath: null,
    original: "",
    modified: disk[rel],
    binary: false,
    status: "modified",
    additions: 0,
    deletions: 0,
  }));
  const store = reviewStore();
  assert.equal(await store.get().markReviewed("/r", "a.ts"), true);
  assert.equal(await store.get().markReviewed("/r", "b.ts"), true);
  await store.get().revalidateReview("/r");
  assert.ok(store.get().reviewMarks["/r"]["a.ts"], "unchanged file keeps its mark");
  disk["a.ts"] = "one\nagain\n";
  await store.get().revalidateReview("/r", ["a.ts"]);
  assert.ok(!store.get().reviewMarks["/r"]["a.ts"], "changed file loses its mark");
  assert.equal(store.get().reviewStale["/r"]["a.ts"], true, "and is flagged as changed since viewed");
  assert.ok(store.get().reviewMarks["/r"]["b.ts"], "other marks stay");
  // Marking again clears the flag; unmark and clear remove everything.
  await store.get().markReviewed("/r", "a.ts");
  assert.ok(!store.get().reviewStale["/r"], "re-marking clears the flag");
  store.get().unmarkReviewed("/r", "a.ts");
  assert.ok(!store.get().reviewMarks["/r"]["a.ts"]);
  store.get().clearReviewed("/r");
  assert.deepEqual(store.get().reviewMarks, {});
});

test("an unreadable diff neither marks nor clears a mark", async () => {
  const store = reviewStore();
  setReviewDiffReader(async () => {
    throw new Error("gone");
  });
  assert.equal(await store.get().markReviewed("/r", "x.ts"), false);
  assert.deepEqual(store.get().reviewMarks, {});
  setReviewDiffReader(async () => ({
    path: "/r/y",
    oldPath: null,
    original: "",
    modified: "y",
    binary: false,
    status: "modified",
    additions: 1,
    deletions: 0,
  }));
  await store.get().markReviewed("/r", "y.ts");
  setReviewDiffReader(async () => {
    throw new Error("mid-write");
  });
  await store.get().revalidateReview("/r");
  assert.ok(store.get().reviewMarks["/r"]["y.ts"], "a failed re-read keeps the mark");
});

test("hydrate drops bad data and keeps valid marks", () => {
  const store = reviewStore();
  store.get().hydrateReview({ version: 1, roots: { "/r": { "a.ts": { fp: "0123456789abcdef", at: 1 }, "../x": { fp: "0123456789abcdef", at: 1 } } } });
  assert.deepEqual(Object.keys(store.get().reviewMarks["/r"]), ["a.ts"]);
  store.get().hydrateReview("not json");
  assert.deepEqual(store.get().reviewMarks, {});
});
