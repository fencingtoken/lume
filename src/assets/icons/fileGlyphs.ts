/**
 * Lume — file-type icon geometry (v4, "outline + monogram").
 *
 * One house language on a 16-unit grid, drawn to sit beside lucide UI icons:
 *
 * - Languages and data formats are compact letter monograms (TS, KT, SQL, …):
 *   no container, set in the UI face at weight 750, cap height ≤ 7.1 units for
 *   one or two letters inside a 13-unit letter box; three-letter words are
 *   tracked tighter and condensed to 86 % (weight 800) into a 15.5-unit box,
 *   cap height 6.5–6.7 units.
 * - Everything else is an outline pictogram: two stroke weights only
 *   (W1 = 1.35 for outlines and identity marks, W2 = 1.0 for secondary
 *   detail), one corner radius (R = 1.5), round caps and joins; fills only
 *   for dots and anchors no larger than 2.4 units.
 * - Documents share one page outline (10 × 12.5 units, folded corner);
 *   folders share one 12.5-unit-wide outline with a distinct open silhouette,
 *   and special folders add a W2 badge inside the body.
 * - Target ink coverage is 25–35 % of the 16 × 16 box per glyph.
 *
 * Pure data: no React, no theme colours. The renderer lives in GlyphSvg.tsx,
 * colours in src/styles/file-icons.css, the public component in FileTypeIcon.tsx.
 */

/** Primary stroke: outlines and identity marks. */
export const W1 = 1.35;
/** Secondary stroke: ruled lines, chart bars, folder badges. */
export const W2 = 1;
/** The one corner radius (stroke centre). */
export const R = 1.5;

export interface GlyphRect {
  x: number;
  y: number;
  w: number;
  h: number;
  rx?: number;
}

export interface GlyphCircle {
  cx: number;
  cy: number;
  r: number;
}

/** One drawn element. Stroked when `weight` is set, filled otherwise. */
export interface GlyphMark {
  d?: string;
  rect?: GlyphRect;
  circle?: GlyphCircle;
  /** Monogram text, set in the UI face (see .file-icon__type). */
  text?: string;
  size?: number;
  x?: number;
  y?: number;
  /** Monogram tracking in ems (default -0.02). */
  tracking?: number;
  /** Monogram horizontal scale around x = 8 (three-letter words only). */
  squeeze?: number;
  /** Monogram anchor (default "middle"). */
  anchor?: "middle" | "end";
  weight?: number;
  /**
   * Brand marks only: paint with the per-tone token `--fi-<tone>-<paint>`
   * (light and dark values in file-icons.css) instead of the tone itself.
   */
  paint?: 1 | 2 | 3;
  /** Brand marks only: a hairline edge under the fill, in token `paint`, `width` units wide. */
  edge?: { paint: 1 | 2 | 3; width: number };
  evenodd?: boolean;
  transform?: string;
}

/** @deprecated v3 name for a mark; kept for source compatibility. */
export type GlyphKnock = GlyphMark;

export interface GlyphDef {
  marks: GlyphMark[];
  /** Folder only: marks used for the expanded (open) state. */
  open?: GlyphMark[];
  /** Folder only: badge drawn inside the body, shifted for the open state. */
  badge?: GlyphMark[];
}

export type GlyphBase = "file" | "folder";


/* ─────────────────────────────────────────────────────────────────────────────
   Builders
   ───────────────────────────────────────────────────────────────────────────── */

/** SF Pro cap height as a fraction of the font size. */
const CAP = 0.71;

/** Largest monogram size (cap height 7.1 units). */
const MONO_MAX = 10;
/** Largest three-letter size (cap height 6.7 units). */
const MONO_MAX_WIDE = 9.4;
/** Monogram letter box width in grid units: 13 for one or two letters, 15.5 for three. */
const MONO_BOX = 13;
const MONO_BOX_WIDE = 15.5;
/**
 * Three-letter words are tracked tighter and condensed to 86 % (set one weight
 * heavier to keep stem width), so their caps stay ≥ 6.5 units — ≥ 6px at the
 * 15px tab size instead of 5.3px.
 */
const TRACK = -0.02;
const TRACK_WIDE = -0.05;
const SQUEEZE_WIDE = 0.86;

/**
 * A monogram whose caps are centred on the grid. `em` is the measured ink
 * width of the text in ems (SF Pro, weight 750, tracking -0.02em); the size is
 * the largest that keeps the word inside its letter box.
 */
const mono = (text: string, em: number): GlyphMark => {
  const wide = text.length >= 3;
  const tracking = wide ? TRACK_WIDE : TRACK;
  const squeeze = wide ? SQUEEZE_WIDE : 1;
  const inkEm = (em + (tracking - TRACK) * (text.length - 1)) * squeeze;
  const size = +Math.min(wide ? MONO_MAX_WIDE : MONO_MAX, (wide ? MONO_BOX_WIDE : MONO_BOX) / inkEm).toFixed(2);
  return { text, size, tracking, squeeze: wide ? squeeze : undefined, x: 8, y: +(8 + (size * CAP) / 2).toFixed(2) };
};
const line = (d: string, weight = W1): GlyphMark => ({ d, weight });
const ring = (cx: number, cy: number, r: number, weight = W1): GlyphMark => ({ circle: { cx, cy, r }, weight });
const dot = (cx: number, cy: number, r: number): GlyphMark => ({ circle: { cx, cy, r } });

/* ─────────────────────────────────────────────────────────────────────────────
   Shared outlines (stroke-centre coordinates, R = 1.5)
   ───────────────────────────────────────────────────────────────────────────── */

/** Page: x 3–13, y 1.75–14.25, folded top-right corner. */
const PAGE = line("M9.5 1.75H4.5A1.5 1.5 0 0 0 3 3.25v9.5a1.5 1.5 0 0 0 1.5 1.5h7a1.5 1.5 0 0 0 1.5-1.5v-7.5Z");
const FOLD = line("M9.5 1.75v2a1.5 1.5 0 0 0 1.5 1.5h2");
const page = (...inner: GlyphMark[]): GlyphMark[] => [PAGE, FOLD, ...inner];

/** Closed folder: x 1.75–14.25, y 2.75–13.25. */
const FOLDER_CLOSED = line(
  "M1.75 4.25a1.5 1.5 0 0 1 1.5-1.5h2.38a1.5 1.5 0 0 1 1.06.44l1.37 1.31h4.69a1.5 1.5 0 0 1 1.5 1.5v5.75a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5Z",
);
/** Open folder: the back panel plus a front flap tilted forward. */
const FOLDER_OPEN_BACK = line(
  "M1.75 12V4.25a1.5 1.5 0 0 1 1.5-1.5h2.38a1.5 1.5 0 0 1 1.06.44l1.37 1.31h3.44a1.5 1.5 0 0 1 1.5 1.5V7.25",
);
const FOLDER_OPEN_FRONT = line(
  "M1.9 12.55l1.6-4.25a1.5 1.5 0 0 1 1.4-.97h8.65a.9.9 0 0 1 .84 1.22l-1.48 3.98a1.5 1.5 0 0 1-1.4.97H3.25a1.5 1.5 0 0 1-1.35-.95Z",
);
const folder = (badge?: GlyphMark[]): GlyphDef => ({
  marks: [FOLDER_CLOSED],
  open: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
  badge,
});

/* ─────────────────────────────────────────────────────────────────────────────
   Brand marks — flat fills, 1–3 per-theme tokens, same 16-unit grid and padding.
   Drawn for Lume, simplified for 15–18px; licences in THIRD-PARTY-NOTICES.md.
   ───────────────────────────────────────────────────────────────────────────── */

const paint = (n: 1 | 2 | 3, d: string, extra: Partial<GlyphMark> = {}): GlyphMark => ({ d, paint: n, ...extra });
const paintDot = (n: 1 | 2 | 3, cx: number, cy: number, r: number): GlyphMark => ({ circle: { cx, cy, r }, paint: n });

/** Rounded 13-unit square (R = 1.5), inset by `i` units. */
const square = (i: number) =>
  `M${3 + i} ${1.5 + i}h${10 - 2 * i}a1.5 1.5 0 0 1 1.5 1.5v${10 - 2 * i}a1.5 1.5 0 0 1-1.5 1.5H${3 + i}a1.5 1.5 0 0 1-1.5-1.5V${3 + i}a1.5 1.5 0 0 1 1.5-1.5Z`;

/** Eight-tooth gear ring for the Rust mark. */
function gearPath(): string {
  const at = (deg: number, r: number) => {
    const a = (deg * Math.PI) / 180;
    return +(8 + r * Math.cos(a)).toFixed(2) + " " + +(8 + r * Math.sin(a)).toFixed(2);
  };
  const points: string[] = [];
  for (let i = 0; i < 8; i++) {
    const a = i * 45 - 90;
    points.push(at(a - 16, 6.05), at(a - 8, 7.25), at(a + 8, 7.25), at(a + 16, 6.05));
  }
  return "M" + points.join("L") + "Z";
}

/** One Python snake; the second is the same shape turned 180°. */
const SNAKE =
  "M8 1.25C5.2 1.25 4.6 2.4 4.6 3.6V5.4H8.2V6.1H3.4C2.1 6.1 1.25 7.1 1.25 8.9 1.25 10.8 2.1 11.75 3.4 11.75H4.6V9.9C4.6 8.6 5.5 7.55 6.8 7.55H9.6C10.7 7.55 11.4 6.8 11.4 5.8V3.6C11.4 2.4 10.4 1.6 9.3 1.4 8.9 1.3 8.4 1.25 8 1.25Z M6.3 2.55a.7.7 0 1 0 0 1.4.7.7 0 1 0 0-1.4Z";

const BRAND_TABLE = {
  /* Go gopher head (adapted, simplified): body 1, eyes and tooth 2, pupils and nose 3. */
  gopher: {
    marks: [
      paintDot(1, 3.1, 3.6, 1.55),
      paintDot(1, 12.9, 3.6, 1.55),
      paint(1, "M8 2.1c3.5 0 5.75 2.35 5.75 5.8v4.3c0 1.3-1.05 2.3-2.35 2.3H4.6c-1.3 0-2.35-1-2.35-2.3V7.9C2.25 4.45 4.5 2.1 8 2.1Z"),
      paintDot(2, 5.55, 6.7, 2.05),
      paintDot(2, 10.45, 6.7, 2.05),
      paintDot(3, 6.15, 6.95, 0.9),
      paintDot(3, 11.05, 6.95, 0.9),
      paint(3, "M8 8.75c.75 0 1.25.35 1.25.8S8.75 10.4 8 10.4s-1.25-.4-1.25-.85.5-.8 1.25-.8Z"),
      paint(2, "M7.15 10.55h1.7v1.25a.45.45 0 0 1-.45.45h-.8a.45.45 0 0 1-.45-.45Z"),
    ],
  },
  /* Python: two snakes in the official colours; light themes add an olive edge (3) to the yellow one. */
  python: {
    marks: [
      paint(1, SNAKE, { evenodd: true }),
      paint(2, SNAKE, { evenodd: true, transform: "rotate(180 8 8)", edge: { paint: 3, width: 1 } }),
    ],
  },
  /* Rust: gear and R in one fill. */
  "rust-gear": {
    marks: [
      paint(1, gearPath() + " M5.6 4.7h3.1a2.05 2.05 0 0 1 1 3.85l1.45 2.75H9.5L8.3 8.9H7.2v2.4H5.6Z M7.2 6v1.65h1.45a.82.82 0 0 0 0-1.65Z", { evenodd: true }),
    ],
  },
  /* Java: Duke — tapered head (1) and round nose (2). */
  duke: {
    marks: [
      paint(1, "M8 1.6c.95 0 1.55.95 2.05 2.25l3.05 7.65c.5 1.3-.4 2.6-1.8 2.6H4.7c-1.4 0-2.3-1.3-1.8-2.6l3.05-7.65C6.45 2.55 7.05 1.6 8 1.6Z"),
      paintDot(2, 8, 8.7, 2.05),
    ],
  },
  /* JavaScript: logo.js square (1) with black letters (2) and an edge ring (3) for light themes. */
  "js-logo": {
    marks: [
      paint(3, square(0)),
      paint(1, square(0.8)),
      { text: "JS", size: 7.6, x: 13.4, y: 13.1, anchor: "end", tracking: -0.03, paint: 2 },
    ],
  },
  /* TypeScript: Lume's own mark — the TS monogram inside a W1 outline tile, in the ts tone. */
  "ts-tile": {
    marks: [line(square(0.75)), { text: "TS", size: 7, x: 8, y: 10.5, tracking: -0.02 }],
  },
} satisfies Record<string, GlyphDef>;

/** Page with lines of text (W2). */
const TEXT_LINES = line("M5.5 8h5M5.5 10.25h5M5.5 12.5h3", W2);

/* ─────────────────────────────────────────────────────────────────────────────
   The table
   ───────────────────────────────────────────────────────────────────────────── */

const GLYPH_TABLE = {
  /* Monograms — languages. Second argument: measured ink width in ems. */
  ts: { marks: [mono("TS", 1.18)] },
  js: { marks: [mono("JS", 1.15)] },
  rust: { marks: [mono("RS", 1.19)] },
  py: { marks: [mono("PY", 1.19)] },
  go: { marks: [mono("GO", 1.41)] },
  java: { marks: [mono("JV", 1.21)] },
  kotlin: { marks: [mono("KT", 1.18)] },
  swift: { marks: [mono("SW", 1.53)] },
  c: { marks: [mono("C", 0.66)] },
  cpp: { marks: [mono("C++", 1.89)] },
  csharp: { marks: [mono("C#", 1.32)] },
  ruby: { marks: [mono("RB", 1.2)] },
  php: { marks: [mono("PHP", 1.87)] },
  lua: { marks: [mono("LUA", 1.82)] },
  dart: { marks: [mono("DT", 1.18)] },
  scala: { marks: [mono("SC", 1.28)] },
  elixir: { marks: [mono("EX", 1.18)] },
  haskell: { marks: [mono("HS", 1.28)] },
  sql: { marks: [mono("SQL", 1.85)] },
  vue: { marks: [mono("VUE", 1.88)] },
  svelte: { marks: [mono("SV", 1.25)] },
  terraform: { marks: [mono("TF", 1.09)] },
  proto: { marks: [mono("PB", 1.18)] },
  graphql: { marks: [mono("GQL", 1.94)] },
  zig: { marks: [mono("ZIG", 1.52)] },
  r: { marks: [mono("R", 0.58)] },

  /* Monograms — document and data formats. */
  md: { marks: [mono("MD", 1.47)] },
  yaml: { marks: [mono("YML", 2.01)] },
  toml: { marks: [mono("TML", 1.93)] },
  csv: { marks: [mono("CSV", 1.95)] },
  tsv: { marks: [mono("TSV", 1.85)] },
  font: { marks: [mono("Aa", 1.18)] },

  /* Pages — every document-like file shares the page outline. */
  file: { marks: page() },
  text: { marks: page(TEXT_LINES) },
  code: { marks: page(line("M6.5 8 5 9.75l1.5 1.75M9.5 8l1.5 1.75-1.5 1.75", W2), line("M8.6 7.6 7.4 11.9", W2)) },
  doc: { marks: page(line("M5.25 7.75l1.1 4.5L8 9.25l1.65 3 1.1-4.5")) },
  pdf: { marks: page(line("M6.25 12.5V7.75h1.9a1.6 1.6 0 0 1 0 3.2h-1.9")) },
  patch: { marks: page(line("M8 6.75v3.5M6.25 8.5h3.5M6.25 12h3.5")) },

  /* Outline pictograms. */
  sheet: {
    marks: [
      line("M3.75 2.25h8.5a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-8.5a1.5 1.5 0 0 1 1.5-1.5Z"),
      line("M2.25 6h11.5M2.25 9.9h11.5M6.25 2.25v11.5", W2),
    ],
  },
  slides: {
    marks: [
      line("M3.25 2.25h9.5a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5v-5.5a1.5 1.5 0 0 1 1.5-1.5Z"),
      line("M8 10.75v3M5.5 13.75h5"),
      line("M5.5 8V6.5M8 8V4.75M10.5 8V5.75", W2),
    ],
  },
  image: {
    marks: [
      line("M3.75 2.75h8.5a1.5 1.5 0 0 1 1.5 1.5v7.5a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5v-7.5a1.5 1.5 0 0 1 1.5-1.5Z"),
      line("M2.5 11.75 5.6 8.7a1 1 0 0 1 1.4 0l4.5 4.4M9.2 10.8l1.3-1.25a1 1 0 0 1 1.4 0l1.75 1.7"),
      dot(10.25, 6.1, 1.15),
    ],
  },
  svg: {
    marks: [
      line("M3.75 12.25C3.75 7.5 12.25 8.5 12.25 3.75"),
      line("M3.75 12.25V8.25M12.25 3.75v4", W2),
      { rect: { x: 2.55, y: 11.05, w: 2.4, h: 2.4, rx: 0.5 } },
      { rect: { x: 11.05, y: 2.55, w: 2.4, h: 2.4, rx: 0.5 } },
      dot(3.75, 8, 0.9),
      dot(12.25, 8, 0.9),
    ],
  },
  video: {
    marks: [
      line("M3.25 3.25h9.5a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5v-6.5a1.5 1.5 0 0 1 1.5-1.5Z"),
      line("M6.6 5.9v4.2a.5.5 0 0 0 .76.43l3.4-2.1a.5.5 0 0 0 0-.86l-3.4-2.1a.5.5 0 0 0-.76.43Z"),
    ],
  },
  audio: { marks: [line("M6 12V3.6l8-1.35v8.4"), ring(4.1, 12, 1.9), ring(12.1, 10.65, 1.9)] },
  notebook: {
    marks: [
      line("M5 1.75h6.75a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-9.5A1.5 1.5 0 0 1 5 1.75Z"),
      line("M2.25 4.75h2.5M2.25 8h2.5M2.25 11.25h2.5"),
      line("M7.25 5.5h3.5M7.25 8h3.5", W2),
    ],
  },
  book: {
    marks: [
      line("M8 4.6v9.15"),
      line("M2 12.5a.75.75 0 0 1-.75-.75v-8.5A.75.75 0 0 1 2 2.5h3.25A2.75 2.75 0 0 1 8 5.25 2.75 2.75 0 0 1 10.75 2.5H14a.75.75 0 0 1 .75.75v8.5a.75.75 0 0 1-.75.75h-3.9A2.1 2.1 0 0 0 8 13.75a2.1 2.1 0 0 0-2.1-1.25Z"),
    ],
  },
  archive: {
    marks: [
      line("M3.25 2.25h9.5a1.5 1.5 0 0 1 1.5 1.5v.25a1.5 1.5 0 0 1-1.5 1.5h-9.5A1.5 1.5 0 0 1 1.75 4v-.25a1.5 1.5 0 0 1 1.5-1.5Z"),
      line("M2.75 5.5v6.75a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5V5.5"),
      line("M6.5 8.5h3"),
    ],
  },
  disk: { marks: [ring(8, 8, 6), ring(8, 8, 1.75, W2), line("M8 3.9a4.1 4.1 0 0 1 4.1 4.1", W2)] },
  pkg: {
    marks: [
      line("M8 2v7.25M5.25 6.5 8 9.25l2.75-2.75"),
      line("M2.25 9.75v2.5a1.5 1.5 0 0 0 1.5 1.5h8.5a1.5 1.5 0 0 0 1.5-1.5v-2.5"),
    ],
  },
  package: { marks: [line("M8 1.75 13.75 4.9v6.2L8 14.25 2.25 11.1V4.9Z"), line("M2.25 4.9 8 8.05l5.75-3.15M8 8.05v6.2", W2)] },
  db: {
    marks: [
      line("M2 3.75a6 2 0 1 0 12 0a6 2 0 1 0-12 0"),
      line("M2 3.75v8.5a6 2 0 0 0 12 0v-8.5"),
      line("M2 8a6 2 0 0 0 12 0", W2),
    ],
  },
  html: { marks: [line("M5.25 3.75 1.75 8l3.5 4.25M10.75 3.75l3.5 4.25-3.5 4.25")] },
  style: { marks: [line("M7.1 2.75 5.6 13.25M10.4 2.75 8.9 13.25M3.25 6h10M2.75 10h10")] },
  json: {
    marks: [
      line("M5.5 2H5a1.5 1.5 0 0 0-1.5 1.5v3c0 .8-.65 1.5-1.5 1.5.85 0 1.5.7 1.5 1.5v3A1.5 1.5 0 0 0 5 14h.5M10.5 14h.5a1.5 1.5 0 0 0 1.5-1.5v-3c0-.8.65-1.5 1.5-1.5-.85 0-1.5-.7-1.5-1.5v-3A1.5 1.5 0 0 0 11 2h-.5"),
      dot(8, 8, 0.95),
    ],
  },
  shell: {
    marks: [
      line("M3.25 2.75h9.5a1.5 1.5 0 0 1 1.5 1.5v7.5a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5v-7.5a1.5 1.5 0 0 1 1.5-1.5Z"),
      line("M4.75 6.25 6.9 8.1l-2.15 1.85M8.5 10.25h2.75"),
    ],
  },
  config: {
    marks: [
      line("M2.25 3.75h5.75M11.5 3.75h2.25M2.25 8h1.5M7.25 8h6.5M2.25 12.25h6.5M12.25 12.25h1.5"),
      ring(9.75, 3.75, 1.75),
      ring(5.5, 8, 1.75),
      ring(10.5, 12.25, 1.75),
    ],
  },
  lock: {
    marks: [
      line("M4.75 7h6.5a1.5 1.5 0 0 1 1.5 1.5v3.75a1.5 1.5 0 0 1-1.5 1.5h-6.5a1.5 1.5 0 0 1-1.5-1.5V8.5A1.5 1.5 0 0 1 4.75 7Z"),
      line("M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2"),
      dot(8, 10.4, 0.95),
    ],
  },
  key: { marks: [ring(5.25, 10.75, 3), line("M7.4 8.6 13.5 2.5M11.25 4.75l1.75 1.75M9.5 6.5l1.25 1.25")] },
  /* Container image config (Dockerfile, compose files): one shipping container, side view with ribs. */
  container: {
    marks: [
      line("M3.25 4h9.5a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 3.25 4Z"),
      line("M4.75 6.25v3.5M7 6.25v3.5M9.25 6.25v3.5M11.5 6.25v3.5", W2),
    ],
  },
  git: { marks: [line("M4 2v8.1M12 6a6 6 0 0 1-6 6"), ring(12, 4, 2), ring(4, 12, 2)] },
  /* Folders — one outline, a distinct open silhouette, W2 badges. */
  folder: folder(),
  "folder-src": folder([line("M6.5 7.25 4.75 9l1.75 1.75M9.5 7.25 11.25 9 9.5 10.75", W2)]),
  "folder-docs": folder([line("M5.25 7.75h5.5M5.25 10.25h3.5", W2)]),
  "folder-assets": folder([line("M4.5 11.25 6.6 9.2a.7.7 0 0 1 1 0l2.6 2.05", W2), dot(10.25, 7.75, 0.95)]),
  "folder-package": folder([line("M8 6.5l2.6 1.35v2.8L8 12l-2.6-1.35v-2.8ZM5.4 7.85 8 9.2l2.6-1.35M8 9.2V12", W2)]),
  "folder-git": folder([line("M6 6.75v4.5M10 7.75c0 1.75-1.5 2.5-4 2.5", W2), dot(6, 6.75, 0.95), dot(6, 11.25, 0.95), dot(10, 7.5, 0.95)]),
  "folder-media": folder([line("M6.75 7.1v3.8l3.25-1.9Z", W2)]),
  "folder-test": folder([line("M5.25 9.1 7.1 10.9l3.65-3.65", W2)]),
  "folder-config": folder([line("M4.75 7.5h2.6M9.85 7.5h1.4M4.75 10.5h.9M8.15 10.5h3.1", W2), ring(8.6, 7.5, 1.25, W2), ring(6.9, 10.5, 1.25, W2)]),
  ...BRAND_TABLE,
} satisfies Record<string, GlyphDef>;

export type GlyphId = keyof typeof GLYPH_TABLE;
export const GLYPHS: Record<GlyphId, GlyphDef> = GLYPH_TABLE;
/** Glyphs painted with per-tone brand tokens rather than the tone alone. */
export const BRAND_GLYPH_IDS = Object.keys(BRAND_TABLE) as GlyphId[];
export const GLYPH_IDS = Object.keys(GLYPH_TABLE) as GlyphId[];

/** Badge placement for an open folder: centred on the tilted front flap. */
export const OPEN_BADGE_TRANSFORM = "translate(8.55 10.1) scale(0.82) translate(-8 -9.25)";

/* ─────────────────────────────────────────────────────────────────────────────
   Semantic colour tones — names only; values live in file-icons.css.
   ───────────────────────────────────────────────────────────────────────────── */

export const TONE_IDS = [
  "ts", "js", "rust", "py", "go", "code", "md", "text", "pdf", "notebook",
  "json", "yaml", "toml", "config", "lock", "style", "html", "image", "svg",
  "video", "audio", "doc", "slides", "sheet",
  "patch", "shell", "git", "archive", "package", "folder", "muted",
  // v4: own tones for formerly borrowed ones, and per-language monograms.
  "csv", "font", "db", "disk", "key", "docker",
  "java", "kotlin", "swift", "c", "cpp", "csharp", "ruby", "php", "lua", "dart", "scala",
  "elixir", "haskell", "sql", "vue", "svelte", "terraform", "proto", "graphql", "zig", "r",
] as const;

export type FileTone = (typeof TONE_IDS)[number];