import { test } from "node:test";
import assert from "node:assert/strict";
import { anchorKey, createSlugger, matchAnchor, slugifyHeading } from "./slug";

test("heading slugs keep CJK text and drop punctuation", () => {
  assert.equal(slugifyHeading("Install & Run"), "install-run");
  assert.equal(slugifyHeading("快速 开始"), "快速-开始");
  assert.equal(slugifyHeading("What's new?"), "whats-new");
  assert.equal(slugifyHeading("  "), "section");
});

test("repeated headings get numbered slugs within one render", () => {
  const slug = createSlugger("nb2-");
  assert.equal(slug("Usage"), "nb2-usage");
  assert.equal(slug("Usage"), "nb2-usage-1");
  assert.equal(slug("Other"), "nb2-other");
});

test("GitHub-style fragments find the heading ids Lume generates", () => {
  const ids = ["install-run", "maxtokens", "quick-start", "usage", "usage-1"];
  // GitHub keeps underscores and every hyphen, and links may use capitals.
  assert.equal(matchAnchor("install--run", ids), "install-run");
  assert.equal(matchAnchor("max_tokens", ids), "maxtokens");
  assert.equal(matchAnchor("-quick-start", ids), "quick-start");
  assert.equal(matchAnchor("Usage", ids), "usage");
  // Exact ids win, so de-duplicated headings stay addressable.
  assert.equal(matchAnchor("usage-1", ids), "usage-1");
  assert.equal(matchAnchor("missing", ids), null);
  assert.equal(matchAnchor("", ids), null);
  assert.equal(anchorKey("Install--Run"), anchorKey("install-run"));
});
