// Shell depth: three layers, in every theme.
//   1. shell  — title bar, activity rail, status bar (darkest)
//   2. panel  — list bodies of sidebar panels / drawers (middle)
//   3. content — editors, previews, viewers, terminal (brightest)
// The tab bar stays between panel and content. Floating surfaces sit above
// content. Reads tokens.css plus the shell / feature CSS so the numbers
// asserted here are the ones the app actually paints.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const TOKENS = fs.readFileSync("src/styles/tokens.css", "utf8");
const SHELL = {
  app: fs.readFileSync("src/styles/shell/app.css", "utf8"),
  titlebar: fs.readFileSync("src/styles/shell/titlebar.css", "utf8"),
  layout: fs.readFileSync("src/styles/shell/layout.css", "utf8"),
  tabbar: fs.readFileSync("src/styles/shell/tabbar.css", "utf8"),
  statusbar: fs.readFileSync("src/styles/shell/statusbar.css", "utf8"),
  branch: fs.readFileSync("src/styles/shell/branch-switcher.css", "utf8"),
};
const EXPLORER = fs.readFileSync("src/features/explorer/styles/sidebar.css", "utf8");
const GIT_PANEL = fs.readFileSync("src/features/git/styles/panel.css", "utf8");
const GIT_CHANGES = fs.readFileSync("src/features/git/styles/changes.css", "utf8");
const GIT_HISTORY = fs.readFileSync("src/features/git/styles/history.css", "utf8");
const SEARCH = fs.readFileSync("src/features/search/search.css", "utf8");
const OUTLINE = fs.readFileSync("src/features/outline/outline.css", "utf8");
const UI = fs.readFileSync("src/styles/ui.css", "utf8");
const OVERLAYS = fs.readFileSync("src/styles/overlays.css", "utf8");
const BASE = fs.readFileSync("src/styles/base.css", "utf8");

const THEMES = ["paper", "linen", "ink", "slate"] as const;
const LIGHT = new Set(["paper", "linen"]);
// Three-layer targets (OKLCH L): adjacent layers 2.2-3.2 points; all three
// 5-6.2 points. Below ~2 points per step the shell, sidebar and editor read as
// one surface, especially near black.
const PAIR = { light: [0.022, 0.032], dark: [0.022, 0.032] } as const;
const TOTAL = [0.05, 0.062] as const;
// The panel is translucent over the shell (the material-opacity setting), so
// the rendered middle layer is the token composited at the default alpha.
const MATERIAL_ALPHA = 0.82;
const MIN_STATE_DELTA = 2;
const MIN_FLOAT_LIFT = 0.015;
// A content viewer may have an inner paper step (--code-bg above --bg).
const MAX_BELOW_CODE = 0.085;

type Rgb = [number, number, number];
const channels = (value: string): Rgb =>
  [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as Rgb;
const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const linear = (value: string): Rgb => channels(value).map(toLinear) as Rgb;
const luminance = (value: string) => {
  const [r, g, b] = linear(value);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function oklab([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
const lightness = (value: string) => oklab(linear(value))[0];
function deltaE(a: string, b: string): number {
  const [p, q] = [oklab(linear(a)), oklab(linear(b))];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) * 100;
}
/** RGB composite of a hex colour at alpha over an opaque hex background. */
function alphaOver(foreground: string, alpha: number, background: string): string {
  const front = channels(foreground);
  const back = channels(background);
  const mixed = front.map((channel, index) => channel * alpha + back[index] * (1 - alpha));
  return "#" + mixed.map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("");
}

/** :root merged with :root[data-theme=theme] declarations (no contrast variants). */
function themeTokens(theme: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of TOKENS.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = match[1]
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split(",")
      .map((selector) => selector.trim());
    if (!selectors.some((selector) => selector === ":root" || selector === ':root[data-theme="' + theme + '"]')) {
      continue;
    }
    const body = match[2].replace(/\/\*[\s\S]*?\*\//g, "");
    for (const decl of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) tokens.set(decl[1], decl[2].trim());
  }
  return tokens;
}
function colour(tokens: Map<string, string>, name: string): string {
  let current = tokens.get(name);
  for (let hops = 0; current?.startsWith("var(") && hops < 6; hops += 1) {
    current = tokens.get(current.slice(6, -1).trim());
  }
  assert.match(current ?? "", /^#[0-9a-f]{6}$/i, "--" + name + " should resolve to a #rrggbb colour");
  return current as string;
}
function triple(tokens: Map<string, string>, name: string): string {
  const current = tokens.get(name) ?? "";
  const match = current.match(/^(\d{1,3}) (\d{1,3}) (\d{1,3})$/);
  assert.ok(match, "--" + name + " should be an \"r g b\" triple, got " + current);
  const hex = (match as RegExpMatchArray).slice(1).map((part) => Number(part).toString(16).padStart(2, "0"));
  return "#" + hex.join("");
}

test("colour helpers match known values", () => {
  assert.ok(Math.abs(contrast("#ffffff", "#000000") - 21) < 1e-9);
  assert.ok(Math.abs(lightness("#ffffff") - 1) < 1e-4);
  assert.equal(alphaOver("#000000", 0.5, "#ffffff").toLowerCase(), "#808080");
});

for (const theme of THEMES) {
  const tokens = themeTokens(theme);
  const light = LIGHT.has(theme);
  const bg = colour(tokens, "bg");
  const codeBg = colour(tokens, "code-bg");
  const shell = colour(tokens, "shell-bg");
  const panelToken = triple(tokens, "panel-rgb");
  const panel = alphaOver(panelToken, MATERIAL_ALPHA, shell);
  const shellHover = colour(tokens, "shell-hover");
  const shellActive = colour(tokens, "shell-active");
  const shellSelected = colour(tokens, "shell-selected");
  const panelHover = colour(tokens, "panel-hover");
  const panelActive = colour(tokens, "panel-active");
  const panelSelected = colour(tokens, "panel-selected");
  const float = triple(tokens, "float-rgb");
  const [minPair, maxPair] = light ? PAIR.light : PAIR.dark;

  test(theme + ": three layers are ordered shell < panel < content", () => {
    const shellL = lightness(shell);
    const panelL = lightness(panel);
    const panelTokenL = lightness(panelToken);
    const contentL = lightness(bg);
    assert.ok(shellL < panelL, theme + ": panel is not above the shell");
    assert.ok(panelL < contentL, theme + ": panel is not below the content canvas");
    // At 100% material opacity the token itself must still be the middle layer.
    assert.ok(shellL < panelTokenL && panelTokenL < contentL, theme + ": panel token is outside shell..content");
    const pair1 = panelL - shellL;
    const pair2 = contentL - panelL;
    assert.ok(pair1 >= minPair && pair1 <= maxPair, theme + ": shell -> panel is " + pair1.toFixed(3));
    assert.ok(pair2 >= minPair && pair2 <= maxPair, theme + ": panel -> content is " + pair2.toFixed(3));
    const total = contentL - shellL;
    assert.ok(total >= TOTAL[0] && total <= TOTAL[1], theme + ": three-layer total is " + total.toFixed(3));
    // The code viewer keeps its inner paper step; the shell stays below it.
    assert.ok(lightness(codeBg) - shellL >= minPair);
    assert.ok(lightness(codeBg) - shellL <= MAX_BELOW_CODE);
  });

  test(theme + ": panel background follows the material opacity setting", () => {
    assert.match(
      TOKENS,
      /--panel-bg:\s*rgb\(var\(--panel-rgb\) \/ var\(--material-alpha\)\)/,
      "panel-bg must composite the panel colour at --material-alpha",
    );
    assert.match(TOKENS, /--material-bg:\s*rgb\(var\(--shell-rgb\) \/ var\(--material-alpha\)\)/);
    // At 45% the panel moves towards the shell, at 100% it reaches the token,
    // but never leaves the shell..content band.
    for (const alpha of [0.45, 1]) {
      const rendered = alphaOver(panelToken, alpha, shell);
      assert.ok(lightness(shell) < lightness(rendered), theme + ": panel disappears into shell at alpha " + alpha);
      assert.ok(lightness(rendered) < lightness(bg), theme + ": panel reaches content at alpha " + alpha);
    }
  });

  test(theme + ": tab bar stays between panel and content", () => {
    const match = SHELL.tabbar.match(/background:\s*rgb\(var\(--panel-rgb\)\s*\/\s*([0-9.]+)\)/);
    assert.ok(match, "tabbar.css should paint rgb(var(--panel-rgb) / alpha)");
    const rendered = alphaOver(panelToken, Number((match as RegExpMatchArray)[1]), bg);
    assert.ok(lightness(rendered) > lightness(panel), theme + ": tab bar should sit above the panel");
    assert.ok(lightness(rendered) < lightness(bg), theme + ": tab bar should stay below content");
    assert.ok(lightness(rendered) - lightness(panel) >= 0.003, theme + ": tab bar and panel are indistinguishable");
    assert.ok(lightness(bg) - lightness(rendered) >= 0.003, theme + ": tab bar and content are indistinguishable");
  });

  test(theme + ": shell and panel row states stay visible on their own surface", () => {
    for (const [name, colourValue] of [
      ["shell hover", shellHover],
      ["shell active", shellActive],
      ["shell selected", shellSelected],
    ] as const) {
      assert.ok(deltaE(shell, colourValue) >= MIN_STATE_DELTA, theme + ": " + name + " is invisible");
    }
    for (const [name, colourValue] of [
      ["panel hover", panelHover],
      ["panel active", panelActive],
      ["panel selected", panelSelected],
    ] as const) {
      const distance = deltaE(panel, colourValue);
      assert.ok(distance >= (name === "panel hover" ? 1.7 : 2.2), theme + ": " + name + " is only " + distance.toFixed(1));
    }
    assert.ok(deltaE(panelHover, panelSelected) >= 2.5, theme + ": hover and current row look alike on the panel");
    // The state remaps feed every tree / Git / search / outline list.
    assert.match(TOKENS, /--surface-2:\s*var\(--shell-hover\)/);
    assert.match(TOKENS, /--surface-2:\s*var\(--panel-hover\)/);
    assert.match(TOKENS, /--surface-3:\s*var\(--panel-active\)/);
    assert.match(TOKENS, /--accent-soft:\s*var\(--panel-selected\)/);
  });

  test(theme + ": text keeps 4.5:1 on every layer and state", () => {
    // Layer 1 (shell).
    for (const surface of [shell, shellHover, shellActive, shellSelected]) {
      for (const name of ["shell-text", "shell-text-2", "shell-text-3", "shell-accent"]) {
        const ratio = contrast(colour(tokens, name), surface);
        assert.ok(ratio >= 4.5, theme + ": --" + name + " " + ratio.toFixed(2) + ":1 on shell " + surface);
      }
    }
    // Layer 2 (panel, at its token, its default composite and its states).
    for (const surface of [panelToken, panel, panelHover, panelActive, panelSelected]) {
      for (const name of ["panel-text", "panel-text-2", "panel-text-3", "panel-accent"]) {
        const ratio = contrast(colour(tokens, name), surface);
        assert.ok(ratio >= 4.5, theme + ": --" + name + " " + ratio.toFixed(2) + ":1 on panel " + surface);
      }
    }
    // Layer 3 (content) keeps its existing ratios.
    for (const name of ["text", "text-2", "text-3", "accent"]) {
      const ratio = contrast(colour(tokens, name), bg);
      assert.ok(ratio >= 4.5, theme + ": content --" + name + " " + ratio.toFixed(2) + ":1");
    }
    // Floors for non-text status marks on both layers' states.
    const markNames = [
      "git-modified-mark",
      "git-added-mark",
      "git-deleted-mark",
      "git-untracked-mark",
      "git-conflicted-mark",
      "git-renamed-mark",
    ];
    for (const surface of [shell, shellHover, shellActive, shellSelected, panel, panelHover, panelActive, panelSelected]) {
      for (const name of markNames) {
        const ratio = contrast(colour(tokens, name), surface);
        assert.ok(ratio >= 3, theme + ": --" + name + " " + ratio.toFixed(2) + ":1 on " + surface);
      }
    }
    // Scoped panel / shell text restores (or beats) the content-canvas ratio.
    for (const [surfaceName, surface, prefix, contentPrefix] of [
      ["shell", shell, "shell", ""],
      ["panel", panel, "panel", ""],
    ] as const) {
      for (const [suffix, contentSuffix] of [
        ["text", "text"],
        ["text-2", "text-2"],
        ["text-3", "text-3"],
        ["accent", "accent"],
        ["git-added", "git-added"],
        ["git-modified", "git-modified"],
        ["git-deleted", "git-deleted"],
        ["git-untracked", "git-untracked"],
        ["git-conflicted", "git-conflicted"],
      ] as const) {
        const before = contrast(colour(tokens, contentPrefix + contentSuffix), bg);
        const after = contrast(colour(tokens, prefix + "-" + suffix), surface);
        assert.ok(after >= before - 0.01, theme + ": " + surfaceName + " --" + prefix + "-" + suffix + " drops from " + before.toFixed(2) + " to " + after.toFixed(2));
      }
    }
  });

  test(theme + ": floating surfaces sit above the content canvas", () => {
    assert.match(
      tokens.get("material-elevated") ?? "",
      /rgb\(var\(--float-rgb\) \/ calc\(var\(--material-alpha\) \+ 0\.08\)\)/,
    );
    const rendered = alphaOver(float, Math.min(1, MATERIAL_ALPHA + 0.08), bg);
    const lift = lightness(rendered) - lightness(bg);
    assert.ok(lift >= MIN_FLOAT_LIFT, theme + ": floating surface is only " + lift.toFixed(3) + " above content");
    assert.ok(lightness(float) > lightness(codeBg), theme + ": float base should be above --code-bg");
    for (const [file, source, pattern] of [
      ["ui.css", UI, /\.lm-modal[\s\S]*?background:\s*var\(--material-elevated\)/],
      ["ui.css", UI, /\.lm-menu[\s\S]*?background:\s*var\(--material-elevated\)/],
      ["overlays.css", OVERLAYS, /\.palette[\s\S]*?background:\s*var\(--material-elevated\)/],
      ["base.css", BASE, /\.lm-portal-tip[\s\S]*?background:\s*rgb\(var\(--float-rgb\)/],
      ["branch-switcher.css", SHELL.branch, /\.branch-pop\s*\{[\s\S]*?background:\s*rgb\(var\(--float-rgb\)\)/],
    ] as const) {
      assert.match(source, pattern, file);
    }
    const floatHover = colour(tokens, "float-hover");
    const floatActive = colour(tokens, "float-active");
    assert.ok(deltaE(float, floatHover) >= MIN_STATE_DELTA, theme + ": float hover is invisible");
    assert.ok(deltaE(float, floatActive) >= MIN_STATE_DELTA, theme + ": float active is invisible");
    for (const surface of [float, floatHover, floatActive]) {
      for (const name of ["text", "text-2", "text-3"]) {
        const ratio = contrast(colour(tokens, name), surface);
        assert.ok(ratio >= 4.5, theme + ": --" + name + " " + ratio.toFixed(2) + ":1 on float " + surface);
      }
    }
  });

  test(theme + ": shell / panel boundaries use 1px dividers and the right surfaces", () => {
    assert.match(SHELL.titlebar, /border-bottom:\s*1px solid var\(--shell-divider\)/);
    assert.match(SHELL.tabbar, /border-bottom:\s*1px solid var\(--shell-divider\)/);
    assert.match(SHELL.statusbar, /border-top:\s*1px solid var\(--shell-divider\)/);
    assert.match(SHELL.layout, /\.app-sidebar[\s\S]*?border-right:\s*1px solid var\(--shell-divider\)/);
    assert.match(SHELL.layout, /\.activity-rail[\s\S]*?border-right:\s*1px solid var\(--shell-divider\)/);
    assert.match(SHELL.layout, /\.app-outline__layer[\s\S]*?border-left:\s*1px solid var\(--shell-divider\)/);
    // Layer 2 containers: panel paint + a divider to the shell header above.
    assert.match(EXPLORER, /\.explorer-body\s*\{[\s\S]*?background:\s*var\(--panel-bg\)/);
    assert.match(EXPLORER, /\.explorer-head\s*\{[\s\S]*?border-bottom:\s*1px solid var\(--shell-divider\)/);
    assert.doesNotMatch(EXPLORER, /\.explorer-head\s*\{[^}]*background:\s*var\(--panel-bg\)/);
    assert.match(GIT_PANEL, /\.git-body\s*\{[\s\S]*?border-top:\s*1px solid var\(--shell-divider\)/);
    assert.match(GIT_PANEL, /\.git-body\s*\{[\s\S]*?background:\s*var\(--panel-bg\)/);
    assert.match(GIT_PANEL, /\.git-panel[\s\S]*?background:\s*transparent/);
    assert.match(GIT_PANEL, /\.git-root-section[\s\S]*?background:\s*var\(--panel-elev\)/);
    assert.match(GIT_CHANGES, /\.git-section__head[\s\S]*?background:\s*var\(--panel-elev\)/);
    assert.match(GIT_HISTORY, /\.git-history__filter[\s\S]*?background:\s*var\(--panel-elev\)/);
    assert.match(GIT_CHANGES, /\.git-commit-box\s*\{[\s\S]*?background:\s*var\(--shell-elev\)/);
    assert.match(SEARCH, /\.search-body\s*\{[\s\S]*?background:\s*var\(--panel-bg\)/);
    assert.match(SEARCH, /\.search-head\s*\{[\s\S]*?border-bottom:\s*1px solid var\(--shell-divider\)/);
    assert.match(OUTLINE, /\.outline__nav\s*\{[\s\S]*?background:\s*var\(--panel-bg\)/);
    assert.match(OUTLINE, /\.outline\s*\{[^}]*background:\s*transparent/);
    // Headers / composers stay on the shell; the sidebar itself is the shell.
    assert.match(SHELL.layout, /\.app-sidebar\s*\{[\s\S]*?background:\s*var\(--material-bg\)/);
    for (const [name, source] of [["titlebar", SHELL.titlebar], ["layout", SHELL.layout]] as const) {
      assert.doesNotMatch(source, /background:\s*var\(--code-bg\)/, name + " should not paint a content surface");
    }
    // Terminal drawer: a content surface with a shell boundary.
    assert.match(SHELL.statusbar, /\.app-terminal__layer\s*\{[\s\S]*?background:\s*var\(--code-bg\)/);
  });

  test(theme + ": outline symbol icons keep their content-canvas contrast", () => {
    const lightBlock = OUTLINE.match(/:root \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const darkBlock = OUTLINE.match(/:root\[data-mode="dark"\] \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const icons = (block: string) => [...block.matchAll(/--outline-sym-[a-z]+:\s*(#[0-9a-f]{6})/gi)].map((m) => m[1]);
    const baseline: Record<string, string> = {
      "#297773": "#2f7d78",
      "#386ca2": "#3d72a8",
      "#7558a0": "#7b5ea7",
      "#ab652e": "#b26a35",
      "#358693": "#3b8c99",
      "#9a741c": "#a07a24",
      "#a1557b": "#a85a80",
      "#4a7f5b": "#4f8560",
      "#76644d": "#7d6a52",
      "#5a6e82": "#5f7488",
      "#83643f": "#8a6a45",
    };
    if (light) {
      const list = icons(lightBlock);
      assert.equal(list.length, 11, "expected eleven light outline icon colours");
      for (const icon of list) {
        const ratio = contrast(icon, panel);
        assert.ok(ratio >= 3, theme + ": outline icon " + icon + " is " + ratio.toFixed(2) + ":1 on the panel");
        const old = baseline[icon.toLowerCase()];
        assert.ok(old, "missing content baseline for " + icon);
        assert.ok(ratio >= contrast(old, bg) - 0.02, theme + ": outline icon " + icon + " lost contrast on the panel");
      }
    } else {
      const list = icons(darkBlock);
      assert.equal(list.length, 11, "expected eleven dark outline icon colours");
      for (const icon of list) {
        const ratio = contrast(icon, panel);
        assert.ok(ratio >= 3, theme + ": outline icon " + icon + " is " + ratio.toFixed(2) + ":1 on the panel");
      }
    }
  });
}
