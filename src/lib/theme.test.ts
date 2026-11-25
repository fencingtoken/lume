import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTheme, resolveTheme, THEME_IDS, THEMES, themeMode } from "./theme";

test("explicit themes resolve to themselves and expose their mode", () => {
  for (const theme of THEMES) {
    assert.equal(resolveTheme(theme.id), theme.id);
    assert.equal(themeMode(theme.id), theme.mode);
  }
  assert.deepEqual(THEME_IDS, ["paper", "linen", "ink", "slate"]);
});

test("follow system maps to the neutral pair", () => {
  // Without matchMedia the helper assumes a dark appearance.
  assert.equal(resolveTheme("system"), "slate");
});

test("applyTheme writes the root attributes and the theme-color meta", () => {
  const meta = { content: "", setAttribute(name: string, value: string) { if (name === "content") this.content = value; } };
  const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
  const previous = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    documentElement: root,
    querySelector: (selector: string) => (selector === 'meta[name="theme-color"]' ? meta : null),
  };
  try {
    assert.equal(applyTheme("paper"), "paper");
    assert.equal(root.dataset.theme, "paper");
    assert.equal(root.dataset.mode, "light");
    assert.equal(root.style.colorScheme, "light");
    assert.equal(meta.content, "#f4efe6");
  } finally {
    (globalThis as { document?: unknown }).document = previous;
  }
});
