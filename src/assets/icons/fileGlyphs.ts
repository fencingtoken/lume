/**
 * Lume — file-type icon geometry.
 *
 * Every icon is drawn on one 16×16 grid so the family shares a single optical
 * rhythm: a 1.4px hairline, rounded joins, a 9×12 page body and a 6×6 mark box.
 * Coordinates are deliberately authored (not generated from a font) so each
 * mark can be nudged for 14–16px rendering instead of scaling a 24px glyph.
 *
 * This module is pure data: no React, no theme colours. The renderer lives in
 * \`GlyphSvg.tsx\`, colours live in \`src/styles/file-icons.css\`.
 */

/** The base silhouette a glyph is drawn on. */
export type GlyphBase = "page" | "folder" | "none";

/** One drawable part of a type mark. */
export interface GlyphPart {
  /** SVG path data, on the 16×16 grid. */
  d: string;
  /** Solid mark (filled with the family ink) instead of a hairline stroke. */
  solid?: boolean;
  /** Stroke width override for hairline marks. */
  weight?: number;
}

/** A complete glyph: silhouette + type mark. */
export interface GlyphDef {
  base: GlyphBase;
  /** Custom silhouette paths when \`base\` is "none". */
  frame?: string[];
  /** Paths filled with the faint family wash (defaults to the frame). */
  wash?: string[];
  /** Fold crease drawn on the page silhouette. */
  fold?: string;
  /** Type mark parts. */
  marks?: GlyphPart[];
}

/* ─────────────────────────────────────────────────────────────────────────────
   Shared silhouettes
   ───────────────────────────────────────────────────────────────────────────── */

/**
 * The document: 9.1 × 12.2, corner radius 1.8, top-right corner cut by a 3.1
 * fold. The body is vertically centred on y = 8.
 */
export const PAGE_FRAME =
  "M5.3 1.9H9.5l3.1 3.1v7.3a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8V3.7a1.8 1.8 0 0 1 1.8-1.8Z";

/** The fold crease: a right angle that reads as a dog-ear at 14px. */
export const PAGE_FOLD = "M9.5 1.9V5h3.1";

/** Closed folder: 10.1 × 10.8 with a 1.7 tab shoulder. */
export const FOLDER_FRAME =
  "M2.85 12.4V4.55a1.45 1.45 0 0 1 1.45-1.45h2.5l1.55 1.75h3.35a1.45 1.45 0 0 1 1.45 1.45v6.1a1.45 1.45 0 0 1-1.45 1.45H4.3a1.45 1.45 0 0 1-1.45-1.45Z";

/** Open folder: the back panel only shows the part the front panel does not cover. */
export const FOLDER_OPEN_BACK =
  "M2.85 12.4V4.55a1.45 1.45 0 0 1 1.45-1.45h2.5l1.55 1.75h3.35a1.45 1.45 0 0 1 1.45 1.45v.3";
export const FOLDER_OPEN_FRONT =
  "M4.55 7.3h7.8a1.05 1.05 0 0 1 1.04 1.2l-1.05 4.5a1.15 1.15 0 0 1-1.13.93H4.0a1.05 1.05 0 0 1-1.04-1.2l1.05-4.5A1.15 1.15 0 0 1 4.55 7.3Z";

/* ─────────────────────────────────────────────────────────────────────────────
   Type marks
   ───────────────────────────────────────────────────────────────────────────── */

/** Six-tooth cog, sampled on a 12-point star so the tips stay crisp at 14px. */
const GEAR =
  "M7.49 6.99L8.51 6.99L8.54 7.72L9.16 7.97L9.69 7.48L10.42 8.21L9.93 8.74L10.18 9.36L10.91 9.39L10.91 10.41L10.18 10.44L9.93 11.06L10.42 11.59L9.69 12.32L9.16 11.83L8.54 12.08L8.51 12.81L7.49 12.81L7.46 12.08L6.84 11.83L6.31 12.32L5.58 11.59L6.07 11.06L5.82 10.44L5.09 10.41L5.09 9.39L5.82 9.36L6.07 8.74L5.58 8.21L6.31 7.48L6.84 7.97L7.46 7.72Z";

/** Mark ids, ordered by family. */
const GLYPH_TABLE = {
  /* Languages — single-letter monograms set a little heavier than the formats. */
  ts: {
    base: "page",
    marks: [{ d: "M5.3 7.35h5.4M8 7.35v5.15", weight: 1.7 }],
  },
  js: {
    base: "page",
    marks: [{ d: "M9.6 7.35v3.05a1.75 1.75 0 0 1-3.5 0", weight: 1.7 }],
  },
  rust: {
    base: "page",
    marks: [
      { d: "M6.2 12.5V7.35h2.25a1.75 1.75 0 0 1 0 3.5H6.2", weight: 1.65 },
      { d: "M8.55 10.85 10.45 12.5", weight: 1.65 },
    ],
  },
  py: {
    base: "page",
    marks: [{ d: "M6.35 12.5V7.35h2.1a1.8 1.8 0 0 1 0 3.6H6.35", weight: 1.65 }],
  },
  go: {
    base: "page",
    marks: [{ d: "M9.33 7.85a2.5 2.5 0 1 0 0 4.1V9.9H7.8", weight: 1.6 }],
  },
  code: {
    base: "page",
    marks: [{ d: "M6.5 7.9 4.6 9.9l1.9 2M9.5 7.9l1.9 2-1.9 2M8.6 7.35 7.4 12.45", weight: 1.45 }],
  },

  /* Documents */
  md: {
    base: "page",
    marks: [
      { d: "M4.9 12.4V7.55l1.35 2.4 1.35-2.4v4.85", weight: 1.45 },
      { d: "M9.9 7.5v3.2M8.85 10.7l1.05 1.15 1.05-1.15", weight: 1.45 },
    ],
  },
  text: {
    base: "page",
    marks: [{ d: "M5.6 8H10.4M5.6 9.9H10.4M5.6 11.8H8.4", weight: 1.4 }],
  },
  pdf: {
    base: "none",
    frame: [
      "M5 5.2h4a1.4 1.4 0 0 1 1.4 1.4v6a1.4 1.4 0 0 1-1.4 1.4H5a1.4 1.4 0 0 1-1.4-1.4V6.6A1.4 1.4 0 0 1 5 5.2Z",
      "M5.1 5.2V4.4A1.2 1.2 0 0 1 6.3 3.2h4.6A1.2 1.2 0 0 1 12.1 4.4v6.4a1.2 1.2 0 0 1-1.2 1.2h-.5",
    ],
    wash: [
      "M5 5.2h4a1.4 1.4 0 0 1 1.4 1.4v6a1.4 1.4 0 0 1-1.4 1.4H5a1.4 1.4 0 0 1-1.4-1.4V6.6A1.4 1.4 0 0 1 5 5.2Z",
    ],
    marks: [{ d: "M4.6 7.6h5.4M4.6 9.1h5.4M4.6 10.6h3.2", weight: 1.35 }],
  },
  notebook: {
    base: "page",
    marks: [
      { d: "M5.1 7.3h2.7v2.7H5.1Z", solid: true },
      { d: "M8.2 7.3h2.7v2.7H8.2ZM5.1 10.4h2.7v2.7H5.1ZM8.2 10.4h2.7v2.7H8.2Z", weight: 1.3 },
    ],
  },

  /* Structured data & config */
  json: {
    base: "page",
    marks: [
      { d: "M7 7.1h-.4l-.45.4v1.7l-.75.7.75.7v1.8l.45.4H7", weight: 1.3 },
      { d: "M9 7.1h.4l.45.4v1.7l.75.7-.75.7v1.8l-.45.4H9", weight: 1.3 },
    ],
  },
  yaml: {
    base: "page",
    marks: [
      { d: "M4.95 8.25h6.1M6.9 7.35v1.8M4.95 11.55h6.1M9.3 10.65v1.8", weight: 1.4 },
    ],
  },
  toml: {
    base: "page",
    marks: [
      {
        d: "M5 7.7h6M9.4 6.9v1.6M5 9.9h6M6.7 9.1v1.6M5 12.1h6M8.9 11.3v1.6",
        weight: 1.35,
      },
    ],
  },
  config: {
    base: "page",
    marks: [
      { d: GEAR, weight: 1.3 },
      { d: "M8 8.7a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4Z", weight: 1.25 },
    ],
  },
  lock: {
    base: "page",
    marks: [
      { d: "M6.4 8.7V7.6a1.6 1.6 0 0 1 3.2 0v1.1", weight: 1.45 },
      {
        d: "M5.5 8.7h5a1.1 1.1 0 0 1 1.1 1.1v2.2a1.1 1.1 0 0 1-1.1 1.1h-5a1.1 1.1 0 0 1-1.1-1.1v-2.2a1.1 1.1 0 0 1 1.1-1.1Z",
        weight: 1.4,
      },
    ],
  },

  /* Web & media */
  style: {
    base: "page",
    marks: [
      { d: "M7.15 7.5 6.5 12.35M9.55 7.5 8.9 12.35M5.05 9.35h5.95M4.85 10.85h5.95", weight: 1.4 },
    ],
  },
  html: {
    base: "page",
    marks: [{ d: "M7.1 7.6 4.85 9.9l2.25 2.3M8.9 7.6l2.25 2.3-2.25 2.3", weight: 1.5 }],
  },
  image: {
    base: "page",
    marks: [
      { d: "M9.95 7.3a.85.85 0 1 0 0 1.7.85.85 0 0 0 0-1.7Z", weight: 1.3 },
      { d: "M5 11.95h6.2M5 11.95l2.35-3.05 1.5 1.9 1-1.1 1.55 1.95", weight: 1.35 },
    ],
  },
  svg: {
    base: "page",
    marks: [
      { d: "M5.15 11.9C6.5 7.2 9.5 12.6 10.85 7.7", weight: 1.45 },
      { d: "M5.15 11.25a.65.65 0 1 0 0 1.3.65.65 0 0 0 0-1.3Z", solid: true },
      { d: "M10.85 7.05a.65.65 0 1 0 0 1.3.65.65 0 0 0 0-1.3Z", solid: true },
    ],
  },
  /**
   * Video: a screen with a solid play head. The bezel is drawn thin so it
   * reads as media rather than a generic play button; the solid triangle is
   * what survives a 14px render.
   */
  video: {
    base: "page",
    marks: [
      {
        d: "M5.9 7.55h4.2a1.05 1.05 0 0 1 1.05 1.05v2.6a1.05 1.05 0 0 1-1.05 1.05H5.9a1.05 1.05 0 0 1-1.05-1.05v-2.6A1.05 1.05 0 0 1 5.9 7.55Z",
        weight: 1.3,
      },
      { d: "M7.2 8.7 9.6 9.9 7.2 11.1Z", solid: true },
    ],
  },
  /**
   * Audio: a beamed pair of eighth notes. Two solid heads and a slanted beam
   * stay legible where a single note's flag collapses into the stem at 15px.
   */
  audio: {
    base: "page",
    marks: [
      { d: "M6.95 11.9V7.55M10.95 11.25V6.9", weight: 1.35 },
      { d: "M6.95 7.55 10.95 6.9v.9L6.95 8.45Z", solid: true },
      { d: "M6 10.95a.95.95 0 1 0 0 1.9.95.95 0 0 0 0-1.9Z", solid: true },
      { d: "M10 10.3a.95.95 0 1 0 0 1.9.95.95 0 0 0 0-1.9Z", solid: true },
    ],
  },

  /* Office: one pictogram per app, at format weight rather than monogram weight. */
  /**
   * Word: a W in a single 1.55 hairline. The letter is the family's only
   * format-as-letter, but at 14px a page of text lines would read as plain
   * text, while the W stays unmistakable next to the Markdown and PDF marks.
   */
  doc: {
    base: "page",
    marks: [{ d: "M5.15 7.6 6.6 12.25 8 9.15 9.4 12.25 10.85 7.6", weight: 1.55 }],
  },
  /**
   * Slides: a presentation screen on a stand with a solid bar chart. The stand
   * and chart distinguish it from the screen-and-play video glyph at 15px.
   */
  slides: {
    base: "page",
    marks: [
      {
        d: "M6.05 7.15h3.9a1.05 1.05 0 0 1 1.05 1.05v2.35a1.05 1.05 0 0 1-1.05 1.05h-3.9a1.05 1.05 0 0 1-1.05-1.05V8.2a1.05 1.05 0 0 1 1.05-1.05Z",
        weight: 1.35,
      },
      { d: "M8 11.6v1.15M6.55 12.75h2.9", weight: 1.25 },
      { d: "M6.15 9.3h1v1.2h-1ZM7.5 8.6h1v1.9h-1ZM8.85 9.75h1v0.75h-1Z", solid: true },
    ],
  },
  /**
   * Sheet: a worksheet grid with a header row. The header band is the
   * difference from the notebook's executed-cell grid.
   */
  sheet: {
    base: "page",
    marks: [
      {
        d: "M6 7.35h4a1 1 0 0 1 1 1v3.6a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-3.6a1 1 0 0 1 1-1Z",
        weight: 1.3,
      },
      { d: "M5 8.7h6M8 8.7v4.25M5 10.8h6", weight: 1.15 },
    ],
  },

  /* Tooling */
  patch: {
    base: "page",
    marks: [
      { d: "M8 6.15v4.2M5.9 8.25h4.2", weight: 1.5 },
      { d: "M5.9 11.9h4.2", weight: 1.5 },
    ],
  },
  shell: {
    base: "page",
    marks: [{ d: "M5.2 8.3 7.6 9.95 5.2 11.6M8.85 11.6h2.3", weight: 1.5 }],
  },
  git: {
    base: "page",
    marks: [
      { d: "M6.3 8.3v3.9", weight: 1.4 },
      { d: "M6.3 9.8C8 9.8 8.7 9.4 9.3 8.55", weight: 1.4 },
      { d: "M6.3 6.7a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6Z", solid: true },
      { d: "M6.3 11.4a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6Z", solid: true },
      { d: "M9.9 7.1a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6Z", solid: true },
    ],
  },
  /**
   * Archive / zip: an archive box with a solid down arrow. The box says
   * "archive", the arrow says "pack into one file" — and it stays a clean
   * silhouette at 15px, unlike a literal zipper.
   */
  archive: {
    base: "page",
    marks: [
      {
        d: "M5.4 7.35h5.2a1 1 0 0 1 1 1v3.4a1 1 0 0 1-1 1H5.4a1 1 0 0 1-1-1V8.35a1 1 0 0 1 1-1Z",
        weight: 1.35,
      },
      { d: "M8 7.4v2.3", weight: 1.45 },
      { d: "M6.95 9.35 8 10.65 9.05 9.35Z", solid: true },
    ],
  },
  package: {
    base: "page",
    marks: [
      {
        d: "M8 7.2 10.9 8.85v3.2L8 13.7l-2.9-1.65v-3.2Z",
        weight: 1.35,
      },
      { d: "M5.1 8.85 8 10.5l2.9-1.65M8 10.5v3.2", weight: 1.35 },
    ],
  },

  /* Plain */
  file: { base: "page" },
  folder: { base: "folder" },

  /* Special folders: the mark sits on the front panel, the silhouette stays neutral. */
  "folder-src": {
    base: "folder",
    marks: [{ d: "M6.95 8.75 5.35 10.15l1.6 1.4M9.05 8.75l1.6 1.4-1.6 1.4", weight: 1.35 }],
  },
  "folder-docs": {
    base: "folder",
    marks: [{ d: "M5.85 9h4.3M5.85 10.2h4.3M5.85 11.4h2.55", weight: 1.3 }],
  },
  "folder-assets": {
    base: "folder",
    marks: [
      { d: "M9.95 8.3a.7.7 0 1 0 0 1.4.7.7 0 0 0 0-1.4Z", solid: true },
      { d: "M5.05 11.85 7.15 9.05l1.2 1.6 1-1.3 1.55 2.5Z", solid: true },
    ],
  },
  "folder-package": {
    base: "folder",
    marks: [
      { d: "M8 8.4 10.4 9.75v2.6L8 13.7l-2.4-1.35v-2.6Z", weight: 1.3 },
      { d: "M5.6 9.75 8 11.1l2.4-1.35M8 11.1v2.6", weight: 1.25 },
    ],
  },
  "folder-git": {
    base: "folder",
    marks: [
      { d: "M6.6 9.2v2.6", weight: 1.3 },
      { d: "M6.6 10.2c1.2 0 1.65-.3 2.1-.9", weight: 1.3 },
      { d: "M6.6 8.2a.65.65 0 1 0 0 1.3.65.65 0 0 0 0-1.3Z", solid: true },
      { d: "M6.6 11.6a.65.65 0 1 0 0 1.3.65.65 0 0 0 0-1.3Z", solid: true },
      { d: "M9.35 8.55a.65.65 0 1 0 0 1.3.65.65 0 0 0 0-1.3Z", solid: true },
    ],
  },
  "folder-media": {
    base: "folder",
    marks: [{ d: "M6.2 8.7 9.6 10.4 6.2 12.1Z", solid: true }],
  },
} satisfies Record<string, GlyphDef>;

/** All glyph ids, derived from the geometry table. */
export type GlyphId = keyof typeof GLYPH_TABLE;

/** The geometry table, typed so lookups always expose every field. */
export const GLYPHS: Record<GlyphId, GlyphDef> = GLYPH_TABLE;

export const GLYPH_IDS = Object.keys(GLYPH_TABLE) as GlyphId[];
/* ─────────────────────────────────────────────────────────────────────────────
   Semantic colour tones — names only. Values live in src/styles/file-icons.css
   so every theme can tune the family independently.
   ───────────────────────────────────────────────────────────────────────────── */

export type FileTone =
  | "ts"
  | "js"
  | "rust"
  | "py"
  | "go"
  | "code"
  | "md"
  | "text"
  | "pdf"
  | "notebook"
  | "json"
  | "yaml"
  | "toml"
  | "config"
  | "lock"
  | "style"
  | "html"
  | "image"
  | "svg"
  | "video"
  | "audio"
  | "doc"
  | "slides"
  | "sheet"
  | "patch"
  | "shell"
  | "git"
  | "archive"
  | "package"
  | "folder"
  | "muted";

/** Every tone that needs a `.file-icon--<tone>` rule in file-icons.css. */
export const TONE_IDS: readonly FileTone[] = [
  "ts", "js", "rust", "py", "go", "code", "md", "text", "pdf", "notebook",
  "json", "yaml", "toml", "config", "lock", "style", "html", "image", "svg",
  "video", "audio", "doc", "slides", "sheet",
  "patch", "shell", "git", "archive", "package", "folder", "muted",
];