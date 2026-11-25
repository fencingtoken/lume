import { test } from "node:test";
import assert from "node:assert/strict";
import type { TFn } from "@/i18n";
import { destinationParts, localizedError, validateDestination, validateName } from "./validate";

// Echo the key so assertions read as the message that would be shown.
const t: TFn = (key) => key;

test("names must be a single, non-reserved path segment", () => {
  assert.equal(validateName(t, "notes.md"), null);
  assert.equal(validateName(t, "  notes.md  "), null);
  for (const bad of ["", "   ", ".", "..", "a/b", "a\\b", "nul\0byte"]) {
    assert.equal(validateName(t, bad), "file.invalidName", JSON.stringify(bad));
  }
  assert.equal(validateName(t, ".git"), "file.reserved");
  assert.equal(validateName(t, ".GIT"), "file.reserved");
  assert.equal(validateName(t, ".github"), null);
});

test("the length limit counts UTF-8 bytes like the native side", () => {
  assert.equal(validateName(t, "a".repeat(255)), null);
  assert.equal(validateName(t, "a".repeat(256)), "file.invalidName");
  // 85 CJK characters are 255 bytes, 86 are 258: under 255 UTF-16 units either way.
  assert.equal(validateName(t, "文".repeat(85)), null);
  assert.equal(validateName(t, "文".repeat(86)), "file.invalidName");
});

test("destinations stay relative to the workspace root", () => {
  assert.equal(validateDestination(t, ""), null);
  assert.equal(validateDestination(t, "./"), null);
  assert.equal(validateDestination(t, "docs/guides"), null);
  assert.equal(validateDestination(t, "/etc"), "file.invalidDest");
  assert.equal(validateDestination(t, "C:\\Users"), "file.invalidDest");
  assert.equal(validateDestination(t, "docs/../.."), "file.invalidDest");
  assert.equal(validateDestination(t, "docs/./x"), "file.invalidDest");
  assert.equal(validateDestination(t, "sub/.Git/hooks"), "file.invalidDest");
});

test("destination segments are normalised", () => {
  assert.deepEqual(destinationParts(" . "), []);
  assert.deepEqual(destinationParts("docs//guides/"), ["docs", "guides"]);
  assert.deepEqual(destinationParts("docs\\guides"), ["docs", "guides"]);
});

test("native errors are shown in the reader's language", () => {
  assert.equal(localizedError(t, new Error("同名文件或文件夹已存在")), "file.exists");
  assert.equal(localizedError(t, new Error("不能修改 .git 中的内容")), "file.reserved");
  assert.equal(localizedError(t, new Error("不能删除工作区根目录")), "file.rootProtected");
  assert.equal(localizedError(t, new Error("This file is outside the opened workspaces")), "file.outsideScope");
  assert.equal(localizedError(t, new Error("不能把文件夹移动到它自身内部")), "file.moveIntoSelf");
  assert.equal(localizedError(t, new Error("目标文件夹不存在")), "file.notFolder");
  assert.equal(localizedError(t, new Error("名称过长")), "file.invalidName");
  assert.equal(localizedError(t, new Error("EMPTY_NAME")), "file.invalidName");
  assert.equal(localizedError(t, "disk full"), "disk full");
});
