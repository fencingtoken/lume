import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IMAGE_PREVIEW_LIMIT,
  TEXT_HIGHLIGHT_LIMIT,
  TEXT_PREVIEW_LIMIT,
  highlightLanguageForPath,
  parseZipJsonFor,
  previewLimitForKind,
  shouldHighlightText,
} from "./preview";

test("text previews get the 2 MiB cap while images keep 24 MiB", () => {
  assert.equal(TEXT_PREVIEW_LIMIT, 2 * 1024 * 1024);
  assert.equal(IMAGE_PREVIEW_LIMIT, 24 * 1024 * 1024);
  assert.equal(previewLimitForKind("text"), TEXT_PREVIEW_LIMIT);
  assert.equal(previewLimitForKind("image"), IMAGE_PREVIEW_LIMIT);
});

test("only known code languages under the highlight size limit are coloured", () => {
  assert.equal(highlightLanguageForPath("src/demo.ts"), "ts");
  assert.equal(highlightLanguageForPath("config.yaml"), "yaml");
  assert.equal(highlightLanguageForPath("data.jsonc"), "jsonc");
  assert.equal(highlightLanguageForPath("README.md"), "md");
  assert.equal(highlightLanguageForPath("notes.txt"), null);
  assert.equal(highlightLanguageForPath("binary"), null);

  assert.equal(shouldHighlightText("demo.ts", "const x = 1;"), true);
  assert.equal(shouldHighlightText("notes.txt", "hello"), false);
  assert.equal(shouldHighlightText("demo.ts", "x".repeat(TEXT_HIGHLIGHT_LIMIT + 1)), false);
  assert.equal(shouldHighlightText("demo.ts", "x".repeat(TEXT_HIGHLIGHT_LIMIT)), true);
});

test("valid JSON and JSONC become tree models", () => {
  const json = parseZipJsonFor("data.json", '{"name":"lume","items":[1,2]}');
  assert.equal(json.status, "valid");
  if (json.status !== "valid") return;
  assert.equal(json.flavor, "json");
  assert.equal(json.model.nodeCount, 5);
  assert.deepEqual(
    json.model.root.children.map((node) => node.keyLabel),
    ["name", "items"],
  );

  const jsonc = parseZipJsonFor("settings.jsonc", '{\n  // comment\n  "theme": "ink",\n  "tabs": [1, 2,],\n}');
  assert.equal(jsonc.status, "valid");
  if (jsonc.status !== "valid") return;
  assert.equal(jsonc.flavor, "jsonc");
  assert.ok(jsonc.model.root.children.some((node) => node.key === "theme"));
});

test("invalid JSON reports its location and non-JSON stays raw", () => {
  const broken = parseZipJsonFor("broken.json", '{"name": "lume", "items": [1, 2, }');
  assert.equal(broken.status, "invalid");
  if (broken.status !== "invalid") return;
  assert.equal(broken.flavor, "json");
  assert.ok(broken.error.line >= 1);
  assert.ok(broken.error.column >= 1);

  assert.equal(parseZipJsonFor("config.yaml", "name: lume").status, "not-json");
  assert.equal(parseZipJsonFor("notes.txt", "{}").status, "not-json");
});
