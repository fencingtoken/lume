import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePatch } from "./patchModel";

const patch = (...lines: string[]) => lines.join("\n") + "\n";

test("counts and line numbers follow the hunk header", () => {
  const parsed = parsePatch(
    patch(
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,3 +10,3 @@ function main() {",
      " keep",
      "-old",
      "+new",
      " tail",
      "\\ No newline at end of file",
    ),
  );
  assert.equal(parsed.looksValid, true);
  assert.equal(parsed.files.length, 1);
  const [file] = parsed.files;
  assert.equal(file.displayPath, "src/a.ts");
  assert.equal(file.status, "modified");
  assert.deepEqual([file.additions, file.deletions], [1, 1]);
  const [hunk] = file.hunks;
  assert.equal(hunk.section, "function main() {");
  assert.deepEqual(
    hunk.lines.map((line) => [line.kind, line.oldLine, line.newLine]),
    [
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["context", 12, 12],
      ["nonewline", null, null],
    ],
  );
});

test("removed '-- ' and added '++ ' lines stay inside their hunk", () => {
  const parsed = parsePatch(
    patch(
      "diff --git a/q.sql b/q.sql",
      "--- a/q.sql",
      "+++ b/q.sql",
      "@@ -1,3 +1,3 @@",
      " select 1;",
      "--- old comment",
      "+++ counter",
      " select 2;",
    ),
  );
  assert.equal(parsed.files.length, 1);
  const [file] = parsed.files;
  assert.equal(file.displayPath, "q.sql");
  assert.deepEqual([file.additions, file.deletions], [1, 1]);
  assert.deepEqual(
    file.hunks[0].lines.map((line) => [line.kind, line.text]),
    [
      ["context", "select 1;"],
      ["del", "-- old comment"],
      ["add", "++ counter"],
      ["context", "select 2;"],
    ],
  );
});

test("a header after a finished hunk starts the next file", () => {
  const parsed = parsePatch(
    patch(
      "--- a/one.txt",
      "+++ b/one.txt",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "--- a/two.txt",
      "+++ b/two.txt",
      "@@ -1 +1 @@",
      "-c",
      "+d",
    ),
  );
  assert.deepEqual(
    parsed.files.map((file) => file.displayPath),
    ["one.txt", "two.txt"],
  );
  assert.equal(parsed.hunks, 2);
});

test("quoted paths decode git's octal UTF-8 escapes", () => {
  const parsed = parsePatch(
    patch(
      'diff --git "a/\\346\\226\\207 \\"x\\".txt" "b/\\346\\226\\207 \\"x\\".txt"',
      "new file mode 100644",
      "--- /dev/null",
      '+++ "b/\\346\\226\\207 \\"x\\".txt"',
      "@@ -0,0 +1 @@",
      "+hi",
    ),
  );
  const [file] = parsed.files;
  assert.equal(file.displayPath, '文 "x".txt');
  assert.equal(file.status, "added");
});

test("unquoted paths with spaces survive a binary diff header", () => {
  const parsed = parsePatch(
    patch(
      "diff --git a/my dir/pic one.png b/my dir/pic one.png",
      "index 1111111..2222222 100644",
      "Binary files a/my dir/pic one.png and b/my dir/pic one.png differ",
    ),
  );
  const [file] = parsed.files;
  assert.equal(file.binary, true);
  assert.equal(file.displayPath, "my dir/pic one.png");
  assert.equal(file.status, "modified");
});

test("rename lines keep a real leading a/ or b/ folder", () => {
  const parsed = parsePatch(
    patch(
      "diff --git a/a/x.txt b/b/x.txt",
      "similarity index 100%",
      "rename from a/x.txt",
      "rename to b/x.txt",
    ),
  );
  const [file] = parsed.files;
  assert.equal(file.oldPath, "a/x.txt");
  assert.equal(file.newPath, "b/x.txt");
  assert.equal(file.status, "renamed");
});

test("plain text is not mistaken for a patch", () => {
  const parsed = parsePatch("hello\nworld\n");
  assert.equal(parsed.looksValid, false);
  assert.equal(parsed.files.length, 0);
});
