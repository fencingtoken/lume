import { test } from "node:test";
import assert from "node:assert/strict";
import type { FileNode } from "@/types";
import { WATCH_PATH_CAP } from "@/lib/watcherLimits";
import {
  createListingOrder,
  createPendingRefresh,
  dirsToRefresh,
  notePendingChange,
  parentRel,
  ruleScope,
  sameListing,
  takePendingRefresh,
} from "./treeRefresh";

const LOADED = ["", "src", "src/app", "src/app/deep", "docs", "docs/api", "assets"];

test("parent of a relative path", () => {
  assert.equal(parentRel("README.md"), "");
  assert.equal(parentRel("src/app/main.ts"), "src/app");
});

test("a changed file refreshes only its folder", () => {
  assert.deepEqual(dirsToRefresh(["src/app/main.ts"], LOADED), ["src/app"]);
  assert.deepEqual(dirsToRefresh(["README.md"], LOADED), [""]);
  // A file inside a folder that is not loaded touches nothing on screen.
  assert.deepEqual(dirsToRefresh(["lib/util.ts"], LOADED), []);
});

test("a changed folder refreshes its parent, itself and loaded folders below it", () => {
  assert.deepEqual(dirsToRefresh(["src/app"], LOADED), ["src", "src/app", "src/app/deep"]);
  assert.deepEqual(dirsToRefresh(["docs"], LOADED), ["", "docs", "docs/api"]);
});

test("prefix siblings are not mistaken for descendants", () => {
  assert.deepEqual(dirsToRefresh(["src/ap"], LOADED), ["src"]);
  assert.deepEqual(dirsToRefresh(["doc"], LOADED), [""]);
});

test("paths are normalised before matching", () => {
  assert.deepEqual(dirsToRefresh(["./src/app/", "src\\app\\x.ts"], LOADED), ["src", "src/app", "src/app/deep"]);
  // The root itself (an empty path) means anything may have changed.
  assert.deepEqual(dirsToRefresh([""], LOADED), LOADED);
});

test("the git marker only re-reads the root listing", () => {
  assert.deepEqual(dirsToRefresh([".git"], LOADED), [""]);
});

test("rule files name the folder they govern", () => {
  assert.equal(ruleScope(".gitignore"), "");
  assert.equal(ruleScope("src/app/.gitignore"), "src/app");
  assert.equal(ruleScope(".git/info/exclude"), "");
  assert.equal(ruleScope("vendor/lib/.git/info/exclude"), "vendor/lib");
  assert.equal(ruleScope("src/not.gitignore"), null);
  assert.equal(ruleScope(".git/.gitignore"), null);
  assert.equal(ruleScope(".git"), null);
});

test("a nested .gitignore re-lists every loaded folder at or below it", () => {
  assert.deepEqual(dirsToRefresh(["src/.gitignore"], LOADED), ["src", "src/app", "src/app/deep"]);
  assert.deepEqual(dirsToRefresh(["src/app/.gitignore"], LOADED), ["src/app", "src/app/deep"]);
  // Not a prefix match: "src/ap" governs nothing loaded.
  assert.deepEqual(dirsToRefresh(["src/ap/.gitignore"], LOADED), []);
});

test("the root .gitignore or the exclude file re-lists every loaded folder", () => {
  assert.deepEqual(dirsToRefresh([".gitignore"], LOADED), LOADED);
  assert.deepEqual(dirsToRefresh([".git/info/exclude", ".git"], LOADED), LOADED);
  const pending = createPendingRefresh();
  notePendingChange(pending, ["docs/api/b.md"]);
  notePendingChange(pending, ["src/.gitignore"]);
  assert.deepEqual(takePendingRefresh(pending, LOADED), ["src", "src/app", "src/app/deep", "docs/api"]);
});

test("pending changes accumulate until they are taken", () => {
  const pending = createPendingRefresh();
  notePendingChange(pending, ["src/app/a.ts"]);
  notePendingChange(pending, ["docs/api/b.md", "assets/c.png"]);
  assert.deepEqual(takePendingRefresh(pending, LOADED), ["src/app", "docs/api", "assets"]);
  assert.deepEqual(takePendingRefresh(pending, LOADED), []);
});

test("unknown or possibly cut path lists refresh every loaded folder", () => {
  const pending = createPendingRefresh();
  notePendingChange(pending, ["src/app/a.ts"]);
  notePendingChange(pending, undefined);
  notePendingChange(pending, ["docs/x.md"]);
  assert.deepEqual(takePendingRefresh(pending, LOADED), LOADED);

  const capped = Array.from({ length: WATCH_PATH_CAP }, (_, index) => "gen/file" + index + ".ts");
  notePendingChange(pending, capped);
  assert.deepEqual(takePendingRefresh(pending, LOADED), LOADED);
  // One path below the cap is a complete list: nothing loaded was touched.
  notePendingChange(pending, capped.slice(1));
  assert.deepEqual(takePendingRefresh(pending, LOADED), []);
});

function node(name: string, size = 1): FileNode {
  return { name, path: "/ws/" + name, relPath: name, kind: "file", size, isSymlink: false, hidden: false };
}

test("identical listings are recognised field by field", () => {
  const listing = [node("a.md"), node("b.md")];
  assert.equal(sameListing(listing, [node("a.md"), node("b.md")]), true);
  assert.equal(sameListing(listing, [node("a.md")]), false);
  assert.equal(sameListing(listing, [node("a.md"), node("c.md")]), false);
  assert.equal(sameListing(listing, [node("a.md"), node("b.md", 2)]), false);
  assert.equal(sameListing(listing, [node("a.md"), { ...node("b.md"), isSymlink: true }]), false);
});

test("an older listing never overwrites a newer one", () => {
  const order = createListingOrder();
  const slow = order.next();
  const fast = order.next();
  assert.equal(order.accept("src", fast), true);
  assert.equal(order.accept("src", slow), false);
  // Folders are ordered independently.
  assert.equal(order.accept("docs", slow), true);
  // A failed newer read claims nothing: the older success still lands.
  const older = order.next();
  order.next();
  assert.equal(order.accept("src", older), true);
});
