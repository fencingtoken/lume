import { test } from "node:test";
import assert from "node:assert/strict";
import { altText, assetMarkdown, isImageName, joinAssetMarkdown, linkTarget, pastedImageName } from "./links";

test("pasted images are named by local time", () => {
  assert.equal(pastedImageName(new Date(2026, 10, 6, 9, 5, 3)), "image-20261106-090503.png");
});

test("image detection uses the extension, case-insensitively", () => {
  assert.equal(isImageName("assets/Shot.PNG"), true);
  assert.equal(isImageName("/a/b/photo.tiff"), true);
  assert.equal(isImageName("report.pdf"), false);
  assert.equal(isImageName(".png"), false);
});

test("paths with spaces or parentheses use the angle-bracket form", () => {
  assert.equal(linkTarget("assets/a.png"), "assets/a.png");
  assert.equal(linkTarget("assets/my cat.png"), "<assets/my cat.png>");
  assert.equal(linkTarget("../x (1).png"), "<../x (1).png>");
  assert.equal(linkTarget("a<b>.png"), "<a%3Cb%3E.png>");
});

test("images become image links, other files plain links", () => {
  assert.equal(assetMarkdown("assets/image-20261126-131200.png"), "![image-20261126-131200](assets/image-20261126-131200.png)");
  assert.equal(assetMarkdown("../docs/spec v2.pdf"), "[spec v2.pdf](<../docs/spec v2.pdf>)");
  assert.equal(assetMarkdown("assets/[draft].png"), "![\\[draft\\]](assets/[draft].png)");
  assert.equal(altText("archive.tar.gz"), "archive.tar");
});

test("several assets: images on their own lines, files inline", () => {
  assert.equal(joinAssetMarkdown(["a.png", "b.png"]), "![a](a.png)\n![b](b.png)");
  assert.equal(joinAssetMarkdown(["a.pdf", "b.zip"]), "[a.pdf](a.pdf) [b.zip](b.zip)");
});
