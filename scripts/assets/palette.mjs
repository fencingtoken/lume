#!/usr/bin/env node
/**
 * Lume file-icon palette generator — one OKLCH curve for every file tone.
 *
 * Each tone is a hue (plus an optional chroma scale and kind); lightness and
 * chroma come from CURVE, per mode. Out-of-gamut colours are pulled in by
 * lowering chroma only, so lightness (and therefore contrast) stays on the curve.
 *
 * Usage (from the repo root):
 *   node scripts/assets/palette.mjs           # contrast report on all four themes
 *   node scripts/assets/palette.mjs --write   # rewrite the token blocks and
 *                                             # .file-icon--<tone> rules in
 *                                             # src/styles/file-icons.css
 *
 * Brand marks (gopher, snakes, Duke, …) paint their parts with BRAND tokens
 * --fi-<tone>-<n>; FIXED tones keep an official colour in every theme.
 *
 * Adding a tone: add it here, add the name to TONE_IDS in
 * src/assets/icons/fileGlyphs.ts, then run --write. Report contrast is measured
 * at the tree's 0.92 row opacity against each theme's --bg.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const toLin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGam = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function oklch(L, C, h) {
  const a = C * Math.cos((h * Math.PI) / 180), b = C * Math.sin((h * Math.PI) / 180);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b, m_ = L - 0.1055613458 * a - 0.0638541728 * b, s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
function hex(L, C, h) {
  let c = C, rgb;
  for (;;) { rgb = oklch(L, c, h); if (rgb.every((v) => v >= 0 && v <= 1) || c <= 0) break; c -= 0.002; }
  return "#" + rgb.map((v) => Math.round(Math.min(1, Math.max(0, toGam(v))) * 255).toString(16).padStart(2, "0")).join("");
}
const lum = (hx) => { const [r, g, b] = [1, 3, 5].map((i) => toLin(parseInt(hx.slice(i, i + 2), 16) / 255)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const blend = (fg, bg, a) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(fg.slice(i, i + 2), 16) * a + parseInt(bg.slice(i, i + 2), 16) * (1 - a)).toString(16).padStart(2, "0")).join("");
const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
// tone: [hue, chromaScale (1 = curve chroma), kind]
const TONES = {
  ts: [232], js: [88], rust: [48], py: [270], go: [195], md: [135],
  java: [32], kotlin: [300], swift: [55], c: [248], cpp: [253], csharp: [292], ruby: [8], php: [278],
  lua: [262], dart: [210], scala: [16], elixir: [305], haskell: [285], sql: [70], vue: [160], svelte: [40],
  terraform: [296], proto: [180], graphql: [340], zig: [80], r: [242],
  pdf: [25], doc: [258], sheet: [152], slides: [58], notebook: [318],
  json: [110], yaml: [310], toml: [0], csv: [145],
  style: [348], html: [36], image: [322], svg: [332], video: [240], audio: [355], font: [315],
  patch: [140], shell: [172], git: [75, 0.8], db: [220], key: [95, 0.85],
  code: [250, 0.38, "n"], text: [80, 0.2, "n"], config: [55, 0.25, "n"], lock: [90, 0.45, "n"], archive: [60, 0.55, "n"],
  package: [240, 0.22, "n"], disk: [225, 0.3, "n"], folder: [70, 0.3, "f"], muted: [80, 0.1, "m"],
};
// One curve: light L/C, dark L/C, per kind.
const CURVE = {
  light: { c: [0.53, 0.105], n: [0.52, 0.105], f: [0.56, 0.105], m: [0.58, 0.105] },
  dark: { c: [0.79, 0.09], n: [0.76, 0.09], f: [0.73, 0.09], m: [0.66, 0.09] },
};
// Brand tones that keep an official colour in every theme (not on the curve).
const FIXED = { docker: ["#1d63ed", "#1d63ed"] };

// Brand-mark paint tokens --fi-<tone>-<n>: [light, dark, role]. "shape" parts must
// clear 3:1 against the tree background; "detail" parts sit inside a shape;
// "edge" parts are hairlines that give a pale official colour its edge.
const BRAND = {
  "go-1": ["#007a99", "#00add8", "shape"], "go-2": ["#ffffff", "#f3f7f9", "detail"], "go-3": ["#13262e", "#0e1015", "detail"],
  "py-1": ["#3776ab", "#3776ab", "shape"], "py-2": ["#ffd43b", "#ffd43b", "detail"], "py-3": ["#7a6a00", "transparent", "edge"],
  "rust-1": ["#a4421a", "#e8875a", "shape"],
  "java-1": ["#1f2124", "#6a7079", "shape"], "java-2": ["#d0281f", "#ff8a7a", "detail"],
  "js-1": ["#f7df1e", "#f7df1e", "detail"], "js-2": ["#000000", "#000000", "detail"], "js-3": ["#7a6a00", "#f7df1e", "edge"],
};

function palette() {
  const out = { light: {}, dark: {} };
  for (const [t, [h, cs = 1, k = "c"]] of Object.entries(TONES)) for (const mode of ["light", "dark"]) {
    const [L, C] = CURVE[mode][k]; out[mode][t] = hex(L, C * cs, h);
  }
  for (const [t, [light, dark]] of Object.entries(FIXED)) { out.light[t] = light; out.dark[t] = dark; }
  return out;
}

const BACKGROUNDS = { linen: "#f1f3f5", paper: "#f4efe6", ink: "#191b20", slate: "#151a1f" };
const LIGHT_THEMES = new Set(["linen", "paper"]);
const ROW_OPACITY = 0.92;

function report() {
  const p = palette();
  for (const tone of Object.keys(p.light)) {
    const cells = Object.entries(BACKGROUNDS).map(([theme, bg]) => {
      const fg = LIGHT_THEMES.has(theme) ? p.light[tone] : p.dark[tone];
      return theme + " " + cr(blend(fg, bg, ROW_OPACITY), bg).toFixed(2);
    });
    console.log([tone.padEnd(10), p.light[tone], p.dark[tone], ...cells].join("  "));
  }
  for (const mode of ["light", "dark"]) {
    const values = Object.values(p[mode]);
    console.log(mode + " duplicates: " + (values.length - new Set(values).size));
  }
  console.log("\nbrand tokens (shape and edge parts must clear 3:1):");
  for (const [token, [light, dark, role]] of Object.entries(BRAND)) {
    const cells = Object.entries(BACKGROUNDS).map(([theme, bg]) => {
      const fg = LIGHT_THEMES.has(theme) ? light : dark;
      return theme + " " + (fg.startsWith("#") ? cr(blend(fg, bg, ROW_OPACITY), bg).toFixed(2) : "  -  ");
    });
    console.log([token.padEnd(8), light.padEnd(11), dark.padEnd(11), role.padEnd(6), ...cells].join("  "));
  }
}

function write() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const file = path.join(root, "src/styles/file-icons.css");
  const p = palette();
  const brand = (mode) => Object.entries(BRAND).map(([t, v]) => "  --fi-" + t + ": " + v[mode === "light" ? 0 : 1] + ";").join("\n");
  const tokens = (mode) => Object.keys(p[mode]).map((t) => "  --fi-" + t + ": " + p[mode][t] + ";").join("\n") + "\n" + brand(mode);
  const rules = Object.keys(p.light).map((t) => ".file-icon--" + t + " { --file-tone: var(--fi-" + t + "); }").join("\n") + "\n";
  const css = fs.readFileSync(file, "utf8");
  const blocks = /:root \{\n[\s\S]*?\n\}\n\n:root\[data-mode="dark"\] \{\n[\s\S]*?\n\}/;
  const toneRules = /(?:\.file-icon--[a-z0-9-]+ \{ --file-tone: var\(--fi-[a-z0-9-]+\); \}\n)+/;
  if (!blocks.test(css) || !toneRules.test(css)) throw new Error("file-icons.css no longer has the expected token/rule blocks");
  const next = css
    .replace(blocks, ":root {\n" + tokens("light") + "\n}\n\n:root[data-mode=\"dark\"] {\n" + tokens("dark") + "\n}")
    .replace(toneRules, rules);
  fs.writeFileSync(file, next);
  console.log(next === css ? "file-icons.css already up to date" : "file-icons.css updated");
}

if (process.argv.includes("--write")) write();
else report();