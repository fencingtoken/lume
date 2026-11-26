import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyContrast,
  applyTheme,
  DARK_THEME_IDS,
  DEFAULT_SYSTEM_DARK_THEME,
  DEFAULT_SYSTEM_LIGHT_THEME,
  LIGHT_THEME_IDS,
  normalizeSystemDarkTheme,
  normalizeSystemLightTheme,
  resolveTheme,
  THEME_IDS,
  THEMES,
  themeMode,
} from "./theme";
import { DEFAULT_SETTINGS } from "./defaults";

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

test("follow system uses the pairing for each appearance", () => {
  const cases: [boolean, { systemLightTheme: string; systemDarkTheme: string }, string][] = [
    [false, { systemLightTheme: "linen", systemDarkTheme: "slate" }, "linen"],
    [true, { systemLightTheme: "linen", systemDarkTheme: "slate" }, "slate"],
    [false, { systemLightTheme: "paper", systemDarkTheme: "ink" }, "paper"],
    [true, { systemLightTheme: "paper", systemDarkTheme: "ink" }, "ink"],
    [false, { systemLightTheme: "paper", systemDarkTheme: "slate" }, "paper"],
    [true, { systemLightTheme: "linen", systemDarkTheme: "ink" }, "ink"],
  ];
  for (const [dark, pairing, expected] of cases) {
    assert.equal(resolveTheme("system", pairing, dark), expected, JSON.stringify({ dark, pairing }));
  }
});

test("follow system defaults to linen / slate without a pairing", () => {
  assert.equal(resolveTheme("system", {}, false), "linen");
  assert.equal(resolveTheme("system", {}, true), "slate");
  assert.equal(DEFAULT_SETTINGS.systemLightTheme, DEFAULT_SYSTEM_LIGHT_THEME);
  assert.equal(DEFAULT_SETTINGS.systemDarkTheme, DEFAULT_SYSTEM_DARK_THEME);
  assert.equal(resolveTheme("system", DEFAULT_SETTINGS, false), "linen");
  assert.equal(resolveTheme("system", DEFAULT_SETTINGS, true), "slate");
});

test("invalid pairing values fall back to the defaults", () => {
  // A dark theme in the light slot (and the reverse) is rejected, as are unknown ids and non-strings.
  for (const bad of ["ink", "slate", "system", "solarized", "", null, undefined, 3, {}]) {
    assert.equal(normalizeSystemLightTheme(bad), "linen", String(bad));
    assert.equal(resolveTheme("system", { systemLightTheme: bad, systemDarkTheme: "ink" }, false), "linen");
  }
  for (const bad of ["paper", "linen", "system", "dracula", "", null, undefined, 0, []]) {
    assert.equal(normalizeSystemDarkTheme(bad), "slate", String(bad));
    assert.equal(resolveTheme("system", { systemLightTheme: "paper", systemDarkTheme: bad }, true), "slate");
  }
  assert.deepEqual(LIGHT_THEME_IDS, ["paper", "linen"]);
  assert.deepEqual(DARK_THEME_IDS, ["ink", "slate"]);
  for (const id of LIGHT_THEME_IDS) assert.equal(normalizeSystemLightTheme(id), id);
  for (const id of DARK_THEME_IDS) assert.equal(normalizeSystemDarkTheme(id), id);
});

test("an explicit theme ignores the pairing and the system appearance", () => {
  for (const theme of THEMES) {
    for (const dark of [false, true]) {
      assert.equal(resolveTheme(theme.id, { systemLightTheme: "paper", systemDarkTheme: "ink" }, dark), theme.id);
    }
  }
});

test("applyTheme follows the pairing and applyContrast toggles data-contrast", () => {
  const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> };
  const previous = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { documentElement: root, querySelector: () => null };
  try {
    // No matchMedia in node: the system appearance reads as dark.
    assert.equal(applyTheme("system", { systemLightTheme: "paper", systemDarkTheme: "ink" }), "ink");
    assert.equal(root.dataset.theme, "ink");
    assert.equal(root.dataset.mode, "dark");
    applyContrast(true);
    assert.equal(root.dataset.contrast, "more");
    applyContrast(false);
    assert.equal("contrast" in root.dataset, false);
  } finally {
    (globalThis as { document?: unknown }).document = previous;
  }
});
