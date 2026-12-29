import { test } from "node:test";
import assert from "node:assert/strict";
import { allFolderPaths, buildArchiveTree, cleanEntryPath, filterTreeRows, visibleTreeRows, type ZipEntryHandle } from "./tree";

function entry(name: string, size = 1): ZipEntryHandle {
  return {
    name,
    dir: name.endsWith("/"),
    date: new Date(0),
    async: async () => new Uint8Array(size),
    _data: { compressedSize: size, uncompressedSize: size },
  };
}

function archive(...names: string[]): ZipEntryHandle[] {
  return names.map((name) => entry(name));
}

test("entry paths cannot escape the archive root", () => {
  assert.equal(cleanEntryPath("../../etc/passwd"), "etc/passwd");
  assert.equal(cleanEntryPath("a/./b//c/../d"), "a/b/d");
  assert.equal(cleanEntryPath("dir\\win\\file.txt"), "dir/win/file.txt");
  assert.equal(cleanEntryPath("/abs/path/"), "abs/path");
  assert.equal(cleanEntryPath("../.."), "");
});

test("control and bidi override characters never reach the listing", () => {
  assert.equal(cleanEntryPath("invoice\u202Efdp.exe"), "invoice\uFFFDfdp.exe");
  assert.equal(cleanEntryPath("a\u0000b/c\nd\u2067e"), "a\uFFFDb/c\uFFFDd\uFFFDe");
  assert.equal(cleanEntryPath("résumé – 履歴書.txt"), "résumé – 履歴書.txt");

  const tree = buildArchiveTree(archive("docs/report\u202Excod.exe"));
  const file = tree.nodesByPath.get("docs/report\uFFFDxcod.exe");
  assert.ok(file, "sanitized path is the lookup key");
  assert.equal(file.name, "report\uFFFDxcod.exe");
  assert.equal(file.kind, "binary");
  assert.ok(tree.handles.get(file.path), "contents stay reachable through the original handle");
});

test("archives build a sorted tree without junk entries", () => {
  const tree = buildArchiveTree(
    archive("b.txt", "src/", "src/main.rs", "src/lib/mod.rs", "__MACOSX/._b.txt", "src/.DS_Store", "A.md"),
  );
  assert.deepEqual(
    tree.root.children.map((node) => node.path),
    ["src", "A.md", "b.txt"],
  );
  assert.deepEqual(tree.counts, { files: 4, folders: 2, bytes: 4 });
  const rows = visibleTreeRows(tree, new Set(["src"]));
  assert.deepEqual(
    rows.rows.map((row) => row.node.path),
    ["src", "src/lib", "src/main.rs", "A.md", "b.txt"],
  );
  assert.deepEqual(
    filterTreeRows(tree, "RS").map((row) => row.node.path),
    ["src/lib/mod.rs", "src/main.rs"],
  );
});

test("the entry cap truncates the listing", () => {
  const names = Array.from({ length: 10 }, (_, index) => "f" + index + ".txt");
  const tree = buildArchiveTree(archive(...names), 4);
  assert.equal(tree.truncated, true);
  assert.equal(tree.counts.files, 4);
});

test("expand-all collects every folder but not the synthetic root", () => {
  const tree = buildArchiveTree(archive("docs/", "docs/guide/readme.md", "src/main.ts", "README.md"));
  assert.deepEqual([...allFolderPaths(tree)].sort(), ["docs", "docs/guide", "src"]);
  const rows = visibleTreeRows(tree, allFolderPaths(tree));
  assert.deepEqual(
    rows.rows.map((row) => row.node.path),
    ["docs", "docs/guide", "docs/guide/readme.md", "src", "src/main.ts", "README.md"],
  );
  assert.equal(rows.hidden, 0);
});
