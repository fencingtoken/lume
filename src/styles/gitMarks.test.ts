// Git status marks (--git-*-mark): the fills for status dots, letter badges
// and other non-text status shapes. Reads tokens.css and checks, per theme:
//  - WCAG 1.4.11: each mark >= 3:1 on every tree row background (normal,
//    hover, focused, active: --bg ... --surface-3, --accent-soft);
//  - the badge letter (--git-mark-ink) >= 4.5:1 on each mark;
//  - pairwise OKLab distance between marks, as seen with normal vision and
//    simulated protanopia / deuteranopia (Machado et al. 2009, severity 1).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync("src/styles/tokens.css", "utf8");
const THEMES = ["paper", "linen", "ink", "slate"] as const;
const STATUSES = ["modified", "added", "deleted", "untracked", "conflicted", "renamed"] as const;
const ROW_BACKGROUNDS = ["bg", "bg-elev", "surface", "surface-2", "surface-3", "accent-soft"];
// OKLab Euclidean distance x 100; ~2 is a just-noticeable difference.
const MIN_DELTA = { normal: 10, deutan: 6, protan: 6 } as const;

/** Custom properties of :root merged with :root[data-theme=theme] (no contrast or mode variants). */
function themeTokens(theme: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = match[1].replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((s) => s.trim());
    if (!selectors.some((s) => s === ":root" || s === `:root[data-theme="${theme}"]`)) continue;
    const body = match[2].replace(/\/\*[\s\S]*?\*\//g, "");
    for (const decl of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) tokens.set(decl[1], decl[2].trim());
  }
  return tokens;
}

function hex(tokens: Map<string, string>, name: string): string {
  let value = tokens.get(name);
  for (let hops = 0; value?.startsWith("var(") && hops < 4; hops += 1) value = tokens.get(value.slice(6, -1));
  assert.match(value ?? "", /^#[0-9a-f]{6}$/i, `--${name} should resolve to a #rrggbb colour`);
  return value as string;
}

type Rgb = [number, number, number];
const channels = (value: string): Rgb => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16) / 255) as Rgb;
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

const CVD: Record<"protan" | "deutan", number[][]> = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
};
function seen(value: string, vision: keyof typeof MIN_DELTA): Rgb {
  const rgb = linear(value);
  if (vision === "normal") return rgb;
  return CVD[vision].map((row) => Math.min(1, Math.max(0, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]))) as Rgb;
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
function deltaE(a: Rgb, b: Rgb): number {
  const [p, q] = [oklab(a), oklab(b)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) * 100;
}

test("colour helpers match known values", () => {
  assert.ok(Math.abs(contrast("#ffffff", "#000000") - 21) < 1e-9);
  assert.ok(Math.abs(contrast("#777777", "#ffffff") - 4.48) < 0.01);
  assert.ok(Math.abs(oklab(linear("#ffffff"))[0] - 1) < 1e-4);
  // Pure red and green collapse towards one colour for a deuteranope.
  assert.ok(deltaE(seen("#ff0000", "deutan"), seen("#00ff00", "deutan")) < deltaE(linear("#ff0000"), linear("#00ff00")) / 2);
});

for (const theme of THEMES) {
  const tokens = themeTokens(theme);
  const marks = Object.fromEntries(STATUSES.map((status) => [status, hex(tokens, `git-${status}-mark`)]));

  test(`${theme}: status marks reach 3:1 on every row background`, () => {
    for (const background of ROW_BACKGROUNDS) {
      const bg = hex(tokens, background);
      for (const status of STATUSES) {
        const ratio = contrast(marks[status], bg);
        assert.ok(ratio >= 3, `${theme} --git-${status}-mark ${marks[status]} on --${background} ${bg}: ${ratio.toFixed(2)}:1`);
      }
    }
  });

  test(`${theme}: badge letters reach 4.5:1 on every mark`, () => {
    const ink = hex(tokens, "git-mark-ink");
    for (const status of STATUSES) {
      const ratio = contrast(ink, marks[status]);
      assert.ok(ratio >= 4.5, `${theme} --git-mark-ink ${ink} on --git-${status}-mark: ${ratio.toFixed(2)}:1`);
    }
  });

  test(`${theme}: marks stay apart with normal vision, protanopia and deuteranopia`, () => {
    for (const vision of ["normal", "protan", "deutan"] as const) {
      for (let i = 0; i < STATUSES.length; i += 1) {
        for (let j = i + 1; j < STATUSES.length; j += 1) {
          const [a, b] = [STATUSES[i], STATUSES[j]];
          const distance = deltaE(seen(marks[a], vision), seen(marks[b], vision));
          assert.ok(distance >= MIN_DELTA[vision], `${theme} ${vision}: ${a} vs ${b} differ by ${distance.toFixed(1)} < ${MIN_DELTA[vision]}`);
        }
      }
    }
  });
}

test("tree and Git panel status shapes use the mark tokens, not the text colours", () => {
  const sources = {
    tree: fs.readFileSync("src/features/explorer/styles/tree.css", "utf8"),
    changes: fs.readFileSync("src/features/git/styles/changes.css", "utf8"),
    panel: fs.readFileSync("src/features/git/styles/panel.css", "utf8"),
  };
  const shapes = [
    [sources.tree, /\.explorer-(?:dot|badge)\.is-[a-z]+\s*\{[^}]*\}/g],
    [sources.changes, /\.git-status-badge--[a-z]+\s*\{[^}]*\}/g],
    [sources.panel, /\.git-group__dot--[a-z]+\s*\{[^}]*\}/g],
  ] as const;
  for (const [source, pattern] of shapes) {
    const rules = [...source.matchAll(pattern)].map((match) => match[0]);
    assert.ok(rules.length >= 4, `expected status rules for ${pattern}`);
    for (const rule of rules) {
      assert.doesNotMatch(rule, /var\(--git-(?:modified|added|deleted|untracked|conflicted)\)|var\(--syn-type\)/, rule);
    }
  }
});
