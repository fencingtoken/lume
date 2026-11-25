import { test } from "node:test";
import assert from "node:assert/strict";
import { fuzzyMatch, fuzzyRank, highlightSegments, type FuzzyResult } from "./fuzzy";

test("an empty query matches everything without highlights", () => {
  assert.deepEqual(fuzzyMatch("", "src/main.ts"), { score: 0, indices: [] });
  assert.deepEqual(fuzzyMatch("   ", "src/main.ts"), { score: 0, indices: [] });
});

test("characters must appear in order", () => {
  assert.equal(fuzzyMatch("tsm", "src/main.ts"), null);
  assert.equal(fuzzyMatch("main.tsx", "main.ts"), null);
  assert.deepEqual(fuzzyMatch("MAIN", "src/main.ts")?.indices, [4, 5, 6, 7]);
});

test("the file name wins over an earlier match inside a folder name", () => {
  // A left-to-right scan alone would highlight "main" inside "domain".
  assert.deepEqual(fuzzyMatch("main", "src/domain/main.ts")?.indices, [11, 12, 13, 14]);
  // ...but a tight early match is kept when the tail only matches loosely.
  assert.deepEqual(fuzzyMatch("ab", "ab/xxb")?.indices, [0, 1]);
});

test("leading or trailing spaces do not change the score", () => {
  const plain = fuzzyMatch("Foo", "lib/Foo.ts");
  assert.ok(plain);
  assert.equal(fuzzyMatch(" Foo", "lib/Foo.ts")?.score, plain.score);
  assert.equal(fuzzyMatch("Foo  ", "lib/Foo.ts")?.score, plain.score);
});

test("indices stay aligned when lower-casing would grow a character", () => {
  const text = "\u0130stanbul.md";
  const match = fuzzyMatch("stan", text);
  assert.deepEqual(match?.indices, [1, 2, 3, 4]);
  assert.deepEqual(highlightSegments(text, match?.indices ?? []), [
    { text: "\u0130", hit: false },
    { text: "stan", hit: true },
    { text: "bul.md", hit: false },
  ]);
});

test("highlight segments alternate between hits and plain text", () => {
  assert.deepEqual(highlightSegments("abc", []), [{ text: "abc", hit: false }]);
  assert.deepEqual(highlightSegments("abcd", [0, 2, 3]), [
    { text: "a", hit: true },
    { text: "b", hit: false },
    { text: "cd", hit: true },
  ]);
});

test("an exact-case consecutive run ranks first", () => {
  const ranked = fuzzyRank("README", ["docs/r/e/a/d/m/e.txt", "README.md", "src/readme-tool/x.ts"], 10);
  assert.deepEqual(
    ranked.map((result) => result.path),
    ["README.md", "docs/r/e/a/d/m/e.txt", "src/readme-tool/x.ts"],
  );
});

function naiveRank(query: string, paths: string[], limit: number): FuzzyResult[] {
  const results: FuzzyResult[] = [];
  for (const path of paths) {
    const match = fuzzyMatch(query, path);
    if (match) results.push({ path, match });
  }
  results.sort((a, b) => {
    if (b.match.score !== a.match.score) return b.match.score - a.match.score;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });
  return results.slice(0, limit);
}

test("bounded ranking returns exactly the top results of a full sort", () => {
  const segments = ["src", "lib", "explorer", "viewer", "docs", "tests", "e", "main"];
  const extensions = [".ts", ".md", ".rs", ""];
  let seed = 11;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const paths: string[] = [];
  for (let index = 0; index < 3000; index += 1) {
    const depth = 1 + Math.floor(random() * 4);
    const parts: string[] = [];
    for (let level = 0; level < depth; level += 1) parts.push(segments[Math.floor(random() * segments.length)]);
    paths.push(parts.join("/") + "/f" + (index % 97) + extensions[index % extensions.length]);
  }
  for (const query of ["e", "ex", "main", "sxt", "zzz"]) {
    for (const limit of [1, 7, 50]) {
      const actual = fuzzyRank(query, paths, limit).map((result) => result.path);
      const expected = naiveRank(query, paths, limit).map((result) => result.path);
      assert.deepEqual(actual, expected, query + " / " + limit);
    }
  }
  assert.deepEqual(fuzzyRank("e", paths, 0), []);
});
