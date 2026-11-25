import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyHref, normalizeAbsolutePath, resolveImageSource, splitHref } from "./paths";

const base = "/repo/docs/guide/README.md";
const root = "/repo";
const toUrl = (path: string) => "lume://localhost" + path;

test("absolute paths collapse dot segments without escaping the root", () => {
  assert.equal(normalizeAbsolutePath("/repo/docs/../src/./a.ts"), "/repo/src/a.ts");
  assert.equal(normalizeAbsolutePath("/../../etc"), "/etc");
});

test("fragments are split off and percent-decoded", () => {
  assert.deepEqual(splitHref("a.md#%E4%B8%AD"), { pathPart: "a.md", anchor: "中" });
  assert.deepEqual(splitHref("a.md#%E0"), { pathPart: "a.md", anchor: "%E0" });
});

test("links are classified relative to the document and the workspace", () => {
  assert.deepEqual(classifyHref("#usage", base, root), { kind: "anchor", href: "#usage", anchor: "usage" });
  assert.equal(classifyHref("https://example.com", base, root).kind, "external");
  assert.equal(classifyHref("vscode://open", base, root).kind, "other");
  assert.deepEqual(classifyHref("../api.md?plain=1#L12", base, root), {
    kind: "doc",
    href: "../api.md?plain=1#L12",
    path: "/repo/docs/api.md",
    anchor: "L12",
  });
  assert.equal(classifyHref("/src/main.ts", base, root).path, "/repo/src/main.ts");
  assert.equal(classifyHref("img%20one.png", base, root).path, "/repo/docs/guide/img one.png");
});

test("local images drop the query and fragment, remote ones are kept as-is", () => {
  const local = resolveImageSource("../assets/logo.png?raw=true", base, root, toUrl);
  assert.equal(local.absolute, "/repo/docs/assets/logo.png");
  assert.equal(local.src, "lume://localhost/repo/docs/assets/logo.png");
  assert.equal(local.relative, "logo.png");
  assert.equal(resolveImageSource("pic.svg#icon", base, root, toUrl).absolute, "/repo/docs/guide/pic.svg");
  const remote = resolveImageSource("https://img.shields.io/badge/x.svg?style=flat", base, root, toUrl);
  assert.equal(remote.src, "https://img.shields.io/badge/x.svg?style=flat");
  assert.equal(remote.absolute, null);
});
