import { test } from "node:test";
import assert from "node:assert/strict";
import { isMarkdownPath, languageLabelForPath, viewerKindForPath } from "./language";

test("viewerKindForPath maps extensions case-insensitively", () => {
  const cases: [string, string][] = [
    ["/ws/README.MD", "markdown"],
    ["/ws/notes.mdx", "markdown"],
    ["/ws/logo.SVG", "image"],
    ["/ws/index.htm", "html"],
    ["/ws/fix.diff", "patch"],
    ["/ws/analysis.ipynb", "notebook"],
    ["/ws/paper.pdf", "pdf"],
    ["/ws/report.docx", "docx"],
    ["/ws/deck.pptx", "pptx"],
    ["/ws/data.ods", "xlsx"],
    ["/ws/bundle.zip", "zip"],
    ["/ws/clip.MOV", "video"],
    ["/ws/voice.m4a", "audio"],
    ["/ws/main.rs", "code"],
  ];
  for (const [path, kind] of cases) assert.equal(viewerKindForPath(path), kind, path);
});

test("files without an extension, dotfiles and dotted folders open as code", () => {
  assert.equal(viewerKindForPath("/ws/Makefile"), "code");
  assert.equal(viewerKindForPath("/ws/.env"), "code");
  // The dot belongs to a folder, not to the file name.
  assert.equal(viewerKindForPath("/ws/site.pdf/LICENSE"), "code");
  assert.equal(viewerKindForPath("/ws/docs.md/notes"), "code");
});

test("languageLabelForPath prefers special names, then the extension", () => {
  assert.equal(languageLabelForPath("/ws/Dockerfile"), "Dockerfile");
  assert.equal(languageLabelForPath("/ws/Cargo.toml"), "Cargo");
  assert.equal(languageLabelForPath("/ws/package.json"), "npm manifest");
  assert.equal(languageLabelForPath("/ws/src/App.TSX"), "TypeScript React");
  assert.equal(languageLabelForPath("/ws/config.weird"), "WEIRD");
  assert.equal(languageLabelForPath("/ws/LICENSE"), "Text");
});

test("isMarkdownPath follows the viewer kind", () => {
  assert.equal(isMarkdownPath("/ws/a.markdown"), true);
  assert.equal(isMarkdownPath("/ws/a.txt"), false);
});
