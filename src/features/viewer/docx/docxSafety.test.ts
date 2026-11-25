import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyDocxHref, hardenDocxNodes } from "./docxSafety";

test("web, mail and phone links are external; script and local schemes are blocked", () => {
  assert.deepEqual(classifyDocxHref("https://example.com/a?b=1#c"), {
    kind: "external",
    url: "https://example.com/a?b=1#c",
  });
  assert.equal(classifyDocxHref("mailto:someone@example.com").kind, "external");
  assert.equal(classifyDocxHref("tel:+12345").kind, "external");
  for (const href of [
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "java\tscript:alert(1)",
    "\u0001javascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "lume://localhost/secret",
    "",
    "relative/page.html",
    "#",
  ]) {
    assert.equal(classifyDocxHref(href).kind, "blocked", href);
  }
  assert.equal(classifyDocxHref(null).kind, "blocked");
});

test("bookmark links resolve to the decoded anchor id", () => {
  assert.deepEqual(classifyDocxHref("#_Toc123"), { kind: "anchor", id: "_Toc123" });
  assert.deepEqual(classifyDocxHref("#Caf%C3%A9"), { kind: "anchor", id: "Café" });
  assert.deepEqual(classifyDocxHref("#100%"), { kind: "anchor", id: "100%" });
});

class FakeElement {
  attributes = new Map<string, string>();
  tag: string;
  children: FakeElement[];
  constructor(tag: string, children: FakeElement[] = [], attributes: Record<string, string> = {}) {
    this.tag = tag;
    this.children = children;
    for (const [name, value] of Object.entries(attributes)) this.attributes.set(name, value);
  }
  matches(selector: string): boolean {
    if (selector === "iframe") return this.tag === "iframe";
    if (selector === "a[href]") return this.tag === "a" && this.attributes.has("href");
    return false;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
}

test("rendered nodes get sandboxed frames and lose unsafe link targets", () => {
  const frame = new FakeElement("iframe", [], { srcdoc: "<script>parent.x()</script>" });
  const evil = new FakeElement("a", [], { href: "javascript:parent.x()" });
  const empty = new FakeElement("a", [], { href: "" });
  const web = new FakeElement("a", [], { href: "https://example.com" });
  const anchor = new FakeElement("a", [], { href: "#intro" });
  const section = new FakeElement("section", [new FakeElement("p", [evil, empty, web, anchor]), frame]);
  const topFrame = new FakeElement("iframe");

  hardenDocxNodes(["text node", null, section, topFrame]);

  assert.equal(frame.getAttribute("sandbox"), "");
  assert.equal(topFrame.getAttribute("sandbox"), "");
  assert.equal(evil.getAttribute("href"), null);
  assert.equal(empty.getAttribute("href"), null);
  assert.equal(web.getAttribute("href"), "https://example.com");
  assert.equal(anchor.getAttribute("href"), "#intro");
});
