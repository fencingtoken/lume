import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitCommitDetail, GitCommitFile, GitDiff, GitFileStatus } from "@/types";
import { commitHeader, filePatch } from "./commitPatch";
import { parsePatch } from "./patchModel";

function file(path: string, status: GitFileStatus = "modified", oldPath: string | null = null): GitCommitFile {
  return { path, oldPath, status, additions: 0, deletions: 0, binary: false };
}

function diff(original: string, modified: string, binary = false): GitDiff {
  return { path: "x", oldPath: null, original, modified, binary, status: "modified", additions: 0, deletions: 0 };
}

const lines = (...items: string[]) => items.join("\n");

test("a modification gets three lines of context", () => {
  const before = "1\n2\n3\n4\n5\n6\n7\n8\n";
  const after = "1\n2\n3\n4\nfive\n6\n7\n8\n";
  assert.equal(
    filePatch(diff(before, after), file("src/n.txt")),
    lines(
      "diff --git a/src/n.txt b/src/n.txt",
      "--- a/src/n.txt",
      "+++ b/src/n.txt",
      "@@ -2,7 +2,7 @@",
      " 2",
      " 3",
      " 4",
      "-5",
      "+five",
      " 6",
      " 7",
      " 8",
    ),
  );
});

test("adding only the final newline is a change", () => {
  assert.equal(
    filePatch(diff("a\nb", "a\nb\n"), file("f.txt")),
    lines(
      "diff --git a/f.txt b/f.txt",
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,2 +1,2 @@",
      " a",
      "-b",
      "\\ No newline at end of file",
      "+b",
    ),
  );
});

test("a last context line without newline carries the marker", () => {
  const patch = filePatch(diff("a\nb\nc", "x\nb\nc"), file("f.txt"));
  assert.ok(patch.endsWith(lines("-a", "+x", " b", " c", "\\ No newline at end of file")), patch);
});

test("identical contents produce no patch", () => {
  assert.equal(filePatch(diff("same\n", "same\n"), file("f.txt")), "");
  assert.equal(filePatch(diff("same\r\n", "same\n"), file("f.txt")), "");
});

test("added, deleted, renamed and binary files get git headers", () => {
  assert.equal(
    filePatch(diff("ignored echo", "one\ntwo\n"), file("new.txt", "added")),
    lines(
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
    ),
  );
  const deleted = filePatch(diff("gone\n", "gone\n"), file("old.txt", "deleted"));
  assert.ok(deleted.includes("deleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone"));
  const renamed = filePatch(diff("a\n", "b\n"), file("to.txt", "renamed", "from.txt"));
  assert.ok(renamed.startsWith("diff --git a/from.txt b/to.txt\nrename from from.txt\nrename to to.txt\n--- a/from.txt"));
  assert.equal(
    filePatch(diff("", "", true), file("img.png")),
    "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ",
  );
});

test("pure renames and empty added/deleted files keep a header-only entry", () => {
  assert.equal(
    filePatch(diff("same\n", "same\n"), file("to.txt", "renamed", "from.txt")),
    lines("diff --git a/from.txt b/to.txt", "similarity index 100%", "rename from from.txt", "rename to to.txt"),
  );
  assert.equal(
    filePatch(diff("", ""), file("empty.txt", "added")),
    lines("diff --git a/empty.txt b/empty.txt", "new file mode 100644"),
  );
  // A backend echoing the working copy for an added file must not hide it.
  assert.equal(
    filePatch(diff("echo\n", "echo\n"), file("blank.txt", "added")),
    lines("diff --git a/blank.txt b/blank.txt", "new file mode 100644", "--- /dev/null", "+++ b/blank.txt", "@@ -0,0 +1,1 @@", "+echo"),
  );
  assert.equal(
    filePatch(diff("", ""), file("gone.txt", "deleted")),
    lines("diff --git a/gone.txt b/gone.txt", "deleted file mode 100644"),
  );
});

test("the generated patch parses back with the same counts", () => {
  const before = Array.from({ length: 40 }, (_, index) => "line " + index).join("\n") + "\n";
  const after = before.replace("line 3\n", "").replace("line 30\n", "line thirty\nextra\n");
  const parsed = parsePatch(filePatch(diff(before, after), file("doc.txt")));
  assert.equal(parsed.looksValid, true);
  assert.equal(parsed.hunks, 2);
  assert.deepEqual([parsed.additions, parsed.deletions], [2, 2]);
});

test("a whole-file rewrite larger than the argument limit still builds", () => {
  const size = 150_000;
  const before = Array.from({ length: size }, (_, index) => "a" + index).join("\n") + "\n";
  const after = Array.from({ length: size }, (_, index) => "b" + index).join("\n") + "\n";
  const patch = filePatch(diff(before, after), file("big.txt"));
  assert.ok(patch.includes("@@ -1,150000 +1,150000 @@"));
});

test("the commit header separates summary and body like git show", () => {
  const detail: GitCommitDetail = {
    commit: {
      id: "abc123",
      shortId: "abc123",
      summary: "Fix the thing",
      body: "Longer text.\n\nSecond paragraph.\n",
      author: "Ada",
      email: "ada@example.com",
      time: 0,
      parents: [],
    },
    files: [],
  };
  assert.equal(
    commitHeader(detail),
    lines(
      "commit abc123",
      "Author: Ada <ada@example.com>",
      "Date:   1970-01-01T00:00:00.000Z",
      "",
      "    Fix the thing",
      "    ",
      "    Longer text.",
      "    ",
      "    Second paragraph.",
    ),
  );
  detail.commit.body = "";
  assert.ok(commitHeader(detail).endsWith("\n\n    Fix the thing"));
});
