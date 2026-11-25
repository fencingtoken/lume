import { test } from "node:test";
import assert from "node:assert/strict";
import { findInPath } from "./eventPath";

// Stand-ins for DOM nodes: only elements have matches(); shadow roots,
// documents and the window do not.
function element(name: string, isLink = false) {
  return { name, matches: (selector: string) => isLink && selector === "a[href]" };
}

test("the innermost link on the composed path wins, across shadow roots", () => {
  const span = element("span");
  const link = element("a", true);
  const shadowRoot = { name: "#shadow-root" };
  const host = element("div.nb-out__html");
  const root = element("div.nb-cells");
  const outerLink = element("a.outer", true);
  const path = [span, link, shadowRoot, host, root, outerLink, { name: "#document" }];
  assert.equal(findInPath(path, root, "a[href]"), link);
});

test("nothing outside the delegation root is returned", () => {
  const span = element("span");
  const root = element("div.md-content");
  const outerLink = element("a.outer", true);
  assert.equal(findInPath([span, root, outerLink], root, "a[href]"), null);
  assert.equal(findInPath([], root, "a[href]"), null);
});

test("the root itself can match", () => {
  const root = element("a", true);
  assert.equal(findInPath([element("span"), root], root, "a[href]"), root);
});
