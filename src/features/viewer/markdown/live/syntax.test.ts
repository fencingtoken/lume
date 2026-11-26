import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdownSyntax } from "./syntax";

function nodes(doc: string): string[] {
  const state = EditorState.create({ doc, extensions: [markdownSyntax()] });
  const tree = ensureSyntaxTree(state, doc.length, 5000);
  assert.ok(tree);
  const out: string[] = [];
  tree.iterate({
    enter(node) {
      out.push(node.name + ":" + doc.slice(node.from, node.to));
    },
  });
  return out;
}

test("inline math follows the texmath dollar rules", () => {
  const found = nodes("A $x^2$ costs $5 or $10 and $$y$$ end").filter((n) => n.startsWith("InlineMath:"));
  assert.deepEqual(found, ["InlineMath:$x^2$", "InlineMath:$$y$$"]);
});

test("block math spans lines and keeps both marks", () => {
  const list = nodes("Text\n\n$$\na+b\n$$\n\nafter");
  assert.ok(list.includes("BlockMath:$$\na+b\n$$"));
  assert.equal(list.filter((n) => n === "BlockMathMark:$$").length, 2);
  assert.ok(list.includes("Paragraph:after"));
});

test("GFM tables, task lists and strikethrough parse", () => {
  const list = nodes("- [ ] task\n\n~~gone~~\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");
  assert.ok(list.some((n) => n.startsWith("Task:")));
  assert.ok(list.some((n) => n.startsWith("TaskMarker:[ ]")));
  assert.ok(list.includes("Strikethrough:~~gone~~"));
  assert.ok(list.some((n) => n.startsWith("Table:")));
  assert.ok(list.includes("TableDelimiter:| - | - |"));
});
