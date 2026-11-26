import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReferenceLocation } from "@/features/codeintel/provider/definitionProvider";
import { currentReferenceIndex, groupReferences, previewParts } from "./references";

const ref = (path: string, line: number, from: number, detail: string): ReferenceLocation => ({
  path,
  line,
  column: 1,
  external: false,
  kind: "func",
  name: "Run",
  detail,
  preview: "Run()",
  isDefinition: false,
  from,
  to: from + 3,
});

test("groups keep provider order and renumber rows in display order", () => {
  const items = [
    ref("/ws/a.go", 1, 0, "a.go:1"),
    ref("/ws/pkg/b.go", 2, 10, "pkg/b.go:2"),
    ref("/ws/a.go", 9, 90, "a.go:9"),
  ];
  const groups = groupReferences(items);
  assert.deepEqual(
    groups.map((group) => [group.file, group.folder, group.rows.map((row) => [row.item.line, row.index])]),
    [
      ["a.go", "", [[1, 0], [9, 1]]],
      ["b.go", "pkg", [[2, 2]]],
    ],
  );
  assert.equal(groupReferences([ref("/g/src/net/http/c.go", 5, 0, "net/http · c.go:5")])[0].folder, "net/http");
});

test("the lookup site is the same-file reference overlapping the identifier", () => {
  const items = [ref("/ws/a.go", 1, 0, "a.go:1"), ref("/ws/b.go", 2, 40, "b.go:2"), ref("/ws/a.go", 3, 40, "a.go:3")];
  assert.equal(currentReferenceIndex(items, "/ws/a.go", 41, 42), 2);
  assert.equal(currentReferenceIndex(items, "/ws/c.go", 41, 42), -1);
});

test("previews split around a whole-word match only", () => {
  assert.deepEqual(previewParts("x := RunAll(); Run()", "Run"), ["x := RunAll(); ", "Run", "()"]);
  assert.deepEqual(previewParts("nothing here", "Run"), ["nothing here", "", ""]);
  assert.deepEqual(previewParts("a.$b()", "$b"), ["a.", "$b", "()"]);
});
