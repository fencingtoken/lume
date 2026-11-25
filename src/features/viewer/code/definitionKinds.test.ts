import test from "node:test";
import assert from "node:assert/strict";
import { FileText, Hash } from "lucide-react";
import { definitionKindIcon, SYMBOL_KIND_ICON } from "./definitionKinds";

test("definition kinds and outline symbol kinds share one icon per kind", () => {
  assert.equal(definitionKindIcon("func"), SYMBOL_KIND_ICON.function);
  assert.equal(definitionKindIcon("function"), SYMBOL_KIND_ICON.function);
  assert.equal(definitionKindIcon("const"), SYMBOL_KIND_ICON.constant);
  assert.equal(definitionKindIcon("attribute"), SYMBOL_KIND_ICON.field);
  assert.equal(definitionKindIcon("package"), SYMBOL_KIND_ICON.module);
  assert.equal(definitionKindIcon("enum"), SYMBOL_KIND_ICON.enum);
  for (const kind of Object.keys(SYMBOL_KIND_ICON)) {
    assert.equal(definitionKindIcon(kind), SYMBOL_KIND_ICON[kind as keyof typeof SYMBOL_KIND_ICON]);
  }
});

test("unknown kinds fall back to a file icon; labels keep their own mark", () => {
  assert.equal(definitionKindIcon(undefined), FileText);
  assert.equal(definitionKindIcon("mystery"), FileText);
  assert.equal(definitionKindIcon("label"), Hash);
});
