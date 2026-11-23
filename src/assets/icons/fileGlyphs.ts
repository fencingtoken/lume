/**
 * Lume — file-type icon geometry (v3).
 *
 * v3 drops the uniform rounded tile entirely: the silhouette itself is the file
 * type. A Word file is a folded paper sheet with a large knocked-out W; Excel is
 * a green worksheet grid with no page behind it; PowerPoint is a wide 16:9 slide;
 * ZIP is a lidded archive box with a zipper; video is a play/film shape; audio is
 * a beamed note; an image is a photo frame; a notebook is bound.
 *
 * Marks are removed from the filled silhouette with an SVG mask, so they show the
 * surface behind the icon (cream on Paper/Linen, near-black on Ink/Slate) with no
 * per-theme foreground colour. All geometry is one 16×16 grid.
 *
 * Pure data: no React, no theme colours. The renderer lives in GlyphSvg.tsx,
 * colours in src/styles/file-icons.css, the public component in FileTypeIcon.tsx.
 */

/* ─────────────────────────────────────────────────────────────────────────────
   Silhouettes
   ───────────────────────────────────────────────────────────────────────────── */

/** Portrait paper sheet with a folded top-right corner (Office pages, PDF). */
const PAPER =
  "M4.6 1.2H9.9L13.6 4.9V13A1.9 1.9 0 0 1 11.7 14.9H4.6A1.9 1.9 0 0 1 2.7 13V3.1A1.9 1.9 0 0 1 4.6 1.2Z";

/** Worksheet grid object — no page, just the sheet of cells. */
const WORKSHEET =
  "M3 1.8H13A1.7 1.7 0 0 1 14.7 3.5V12.5A1.7 1.7 0 0 1 13 14.2H3A1.7 1.7 0 0 1 1.3 12.5V3.5A1.7 1.7 0 0 1 3 1.8Z";

/** Wide 16:9 presentation slide. */
const SLIDE =
  "M2.1 3.9H13.9A1.3 1.3 0 0 1 15.2 5.2V10.8A1.3 1.3 0 0 1 13.9 12.1H2.1A1.3 1.3 0 0 1 0.8 10.8V5.2A1.3 1.3 0 0 1 2.1 3.9Z";

/** Archive box: a lid and a body with a visible seam between them. */
const BOX_LID = "M3.6 1.9H12.4A1.7 1.7 0 0 1 14.1 3.6V4.9H1.9V3.6A1.7 1.7 0 0 1 3.6 1.9Z";
const BOX_BODY = "M2.5 5.3H13.5A1.6 1.6 0 0 1 15.1 6.9V12.2A1.7 1.7 0 0 1 13.4 13.9H2.6A1.7 1.7 0 0 1 0.9 12.2V6.9A1.6 1.6 0 0 1 2.5 5.3Z";

/** Photo frame ring: outer frame with a punched-out window. */
const FRAME_RING =
  "M3.6 1.8H12.4A1.8 1.8 0 0 1 14.2 3.6V12.4A1.8 1.8 0 0 1 12.4 14.2H3.6A1.8 1.8 0 0 1 1.8 12.4V3.6A1.8 1.8 0 0 1 3.6 1.8ZM4.4 4.2V11.8H11.6V4.2Z";

/** Notebook page (binding holes are knocked out below). */
const NOTEBOOK =
  "M4.2 1.4H11.8A1.9 1.9 0 0 1 13.7 3.3V12.7A1.9 1.9 0 0 1 11.8 14.6H4.2A1.9 1.9 0 0 1 2.3 12.7V3.3A1.9 1.9 0 0 1 4.2 1.4Z";

/** Disk image: a wide drive with a slot and a downward arrow. */
const DISK =
  "M2.8 4.0H13.2A1.8 1.8 0 0 1 15.0 5.8V11A1.8 1.8 0 0 1 13.2 12.8H2.8A1.8 1.8 0 0 1 1.0 11V5.8A1.8 1.8 0 0 1 2.8 4.0Z";

/** Installer package: a 3D box with a downward arrow. */
const PACKAGE_BOX = "M8 1.9 13.7 5.1V10.7L8 13.9 2.3 10.7V5.1Z";

/** Database cylinder: top ellipse plus body. */
const DB_TOP = "M8 2.3c3.4 0 5.8 1.1 5.8 2.4S11.4 7.1 8 7.1 2.2 6 2.2 4.7 4.6 2.3 8 2.3Z";
const DB_BODY =
  "M2.2 4.7v6.5c0 1.3 2.4 2.4 5.8 2.4s5.8-1.1 5.8-2.4V4.7c0 1.3-2.4 2.4-5.8 2.4S2.2 6 2.2 4.7Z";

/** Tabbed folder. */
const FOLDER_CLOSED =
  "M2.85 12.4V4.55a1.45 1.45 0 0 1 1.45-1.45h2.5l1.55 1.75h3.35a1.45 1.45 0 0 1 1.45 1.45v6.1a1.45 1.45 0 0 1-1.45 1.45H4.3a1.45 1.45 0 0 1-1.45-1.45Z";
const FOLDER_OPEN_BACK =
  "M2.85 12.4V4.55a1.45 1.45 0 0 1 1.45-1.45h2.5l1.55 1.75h3.35a1.45 1.45 0 0 1 1.45 1.45v.3";
const FOLDER_OPEN_FRONT =
  "M4.55 7.3h7.8a1.05 1.05 0 0 1 1.04 1.2l-1.05 4.5a1.15 1.15 0 0 1-1.13.93H4.0a1.05 1.05 0 0 1-1.04-1.2l1.05-4.5A1.15 1.15 0 0 1 4.55 7.3Z";

/* ─────────────────────────────────────────────────────────────────────────────
   Knock-out parts
   ───────────────────────────────────────────────────────────────────────────── */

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

export interface GlyphKnock {
  d?: string;
  rect?: GlyphRect;
  circle?: GlyphCircle;
  text?: string;
  size?: number;
  x?: number;
  y?: number;
  weight?: number;
  /** Render in white (Office/PDF product marks) instead of the tone. */
  white?: boolean;
  /** Extra opacity for marks (fold shading). */
  opacity?: number;
}

export interface GlyphDef {
  field: string[];
  openField?: string[];
  knock?: GlyphKnock[];
  /** Tone-coloured marks drawn without any field (typographic families). */
  marks?: GlyphKnock[];
}

export type GlyphBase = "file" | "folder";

/* ─────────────────────────────────────────────────────────────────────────────
   Builders
   ───────────────────────────────────────────────────────────────────────────── */

const typeMono = (text: string, size: number, y = 11.1): GlyphKnock => ({ text, size, x: 8, y });
const bar = (
  x: number,
  y: number,
  w: number,
  h: number,
  rx = 0.45,
  white = false,
  opacity?: number,
): GlyphKnock => ({
  rect: { x, y, w, h, rx },
  white,
  opacity,
});
const dot = (cx: number, cy: number, r: number): GlyphKnock => ({ circle: { cx, cy, r } });
const stroke = (d: string, weight: number): GlyphKnock => ({ d, weight });
const fill = (d: string): GlyphKnock => ({ d });

/* ─────────────────────────────────────────────────────────────────────────────
   The table
   ───────────────────────────────────────────────────────────────────────────── */

const GLYPH_TABLE = {
  /* Typographic families — the letters ARE the icon. No page, no field. */
  ts: { field: [], marks: [typeMono("TS", 10.6)] },
  js: { field: [], marks: [typeMono("JS", 10.6)] },
  rust: { field: [], marks: [typeMono("RS", 10.6)] },
  py: { field: [], marks: [typeMono("PY", 10.6)] },
  go: { field: [], marks: [typeMono("GO", 10.6)] },
  code: { field: [], marks: [typeMono("CO", 10.4)] },

  /* Documents */
  md: { field: [], marks: [typeMono("MD", 10.6)] },
  text: {
    field: [],
    marks: [bar(4.2, 5.0, 7.6, 1.9, 0.95), bar(4.2, 8.05, 7.6, 1.9, 0.95), bar(4.2, 11.1, 4.9, 1.9, 0.95)],
  },
  doc: {
    field: [PAPER],
    marks: [
      { d: "M9.9 1.2 13.6 4.9H9.9Z", white: true, opacity: 0.45 },
      { d: "M9.9 1.2V4.9H13.6", weight: 0.8, white: true, opacity: 0.65 },
      { text: "W", size: 11.0, x: 8, y: 12.5, white: true },
      bar(4.4, 13.55, 7.4, 0.55, 0.27, true, 0.7),
    ],
  },
  pdf: {
    field: [PAPER],
    marks: [
      { d: "M9.9 1.2 13.6 4.9H9.9Z", white: true, opacity: 0.45 },
      { d: "M9.9 1.2V4.9H13.6", weight: 0.8, white: true, opacity: 0.65 },
      { text: "P", size: 9.8, x: 5.1, y: 12.2, white: true },
      { text: "DF", size: 4.4, x: 10.5, y: 11.9, white: true },
      { d: "M4.2 12.8c1.3-1.0 2.5 1.0 3.8 0s2.5 1.0 3.8 0", weight: 1.0, white: true },
      bar(4.4, 13.55, 7.4, 0.55, 0.27, true, 0.7),
    ],
  },
  patch: {
    field: [],
    marks: [stroke("M8 3.4v4.8M5.7 5.8h4.6", 2.2), stroke("M5.7 12.0h4.6", 2.2)],
  },
  shell: {
    field: [],
    marks: [stroke("M4.5 4.3 9.2 8.2l-4.7 3.9M10.5 12.1h2.7", 2.4)],
  },
  html: {
    field: [],
    marks: [stroke("M6.6 3.8 2.7 8l3.9 4.2M9.4 3.8 13.3 8l-3.9 4.2", 2.3)],
  },
  style: {
    field: [],
    marks: [stroke("M7.7 3.2 5.8 12.8M10.2 3.2 8.3 12.8M4.1 6.5h7.8M3.7 9.5h7.8", 2.0)],
  },
  json: {
    field: [],
    marks: [stroke("M6.1 2.8H4.7L3.5 4.2v2.8L1.8 8.4l1.7 1.4v2.8l1.2 1.4h1.4M9.9 2.8h1.4l1.2 1.4v2.8l1.7 1.4-1.7 1.4v2.8l-1.2 1.4H9.9", 2.0)],
  },
  yaml: {
    field: [],
    marks: [stroke("M3.8 5.2h8.4M3.8 10.8h8.4", 2.1), dot(6.2, 5.2, 1.6), dot(9.8, 10.8, 1.6)],
  },
  toml: {
    field: [],
    marks: [stroke("M3.8 4.1h8.4M3.8 8h8.4M3.8 11.9h8.4", 2.0), dot(7.2, 4.1, 1.45), dot(10.3, 8, 1.45), dot(5.7, 11.9, 1.45)],
  },
  config: {
    field: [],
    marks: [
      stroke("M8 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z", 2.1),
      stroke("M8 2.0v2.0M8 12.0v2.0M2.0 8h2.0M12.0 8h2.0M3.8 3.8l1.4 1.4M10.8 10.8l1.4 1.4M12.2 3.8l-1.4 1.4M5.2 10.8l-1.4 1.4", 2.1),
    ],
  },
  lock: {
    field: [],
    marks: [stroke("M6.4 8.1V6.4a1.6 1.6 0 0 1 3.2 0v1.7", 2.0), bar(4.8, 8.1, 6.4, 5.0, 1.4), dot(8, 10.5, 0.9)],
  },
  git: {
    field: [],
    marks: [
      stroke("M6.2 4.4v7.2M6.2 9.5c2.4 0 3.3-1.1 3.9-2.4", 1.9),
      dot(6.2, 4.3, 1.2),
      dot(6.2, 11.7, 1.2),
      dot(10.1, 6.9, 1.2),
    ],
  },
  package: {
    field: [],
    marks: [stroke("M8 2.8 13.1 5.6v5.6L8 14 2.9 11.2V5.6Z", 1.9), stroke("M2.9 5.6 8 8.4l5.1-2.8M8 8.4V14", 1.7)],
  },
  file: { field: [], marks: [typeMono("?", 10.4, 11.4)] },

  /* Typographic object extras */
  font: { field: [], marks: [typeMono("Aa", 8.8, 11.2)] },


  /* Worksheet — green Excel tablet with white grid and bold X. */
  sheet: {
    field: [WORKSHEET],
    marks: [
      bar(1.3, 4.25, 13.4, 1.35, 0, true),
      bar(7.55, 5.6, 0.9, 8.6, 0, true, 0.55),
      bar(1.3, 8.95, 13.4, 0.9, 0, true, 0.55),
      { d: "M4.0 10.0 11.4 12.8M11.4 10.0 4.0 12.8", weight: 1.5, white: true },
    ],
  },

  /* Presentation — orange 16:9 slide with large white P + small chart. */
  slides: {
    field: [SLIDE],
    marks: [
      { text: "P", size: 9.6, x: 5.7, y: 11.3, white: true },
      bar(9.4, 8.7, 1.0, 2.2, 0.3, true),
      bar(10.8, 7.3, 1.0, 3.6, 0.3, true),
      bar(12.2, 9.6, 1.0, 1.3, 0.3, true),
    ],
  },

  /* Video — a play/film shape, not a card. */
  video: {
    field: ["M5.5 2.3 14.6 8 5.5 13.7Z"],
    knock: [],
  },

  /* Audio — a beamed note built from heads, stems and beam. */
  audio: {
    field: [
      "M5.9 10.6a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5Z",
      "M11.0 9.7a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5Z",
      "M6.1 2.8h1.7v9.2H6.1Z",
      "M11.2 1.9h1.7v9.2h-1.7Z",
      "M6.1 2.8 11.2 1.9v2.0L6.1 4.8Z",
    ],
    knock: [],
  },

  /* Image — photo frame ring with a mountain and sun inside the window. */
  image: {
    field: [
      FRAME_RING,
      "M4.4 11.8 6.9 7.5 8.5 9.9 9.4 8.7 11.6 11.8Z",
      "M10.3 5.2a1.15 1.15 0 1 0 0 2.3 1.15 1.15 0 0 0 0-2.3Z",
    ],
    knock: [],
  },
  svg: {
    field: [
      FRAME_RING,
      "M5.0 11.1 4.0 10.2 10.8 4.9 11.8 5.8Z",
      "M4.9 9.6a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1Z",
      "M10.9 5.0a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1Z",
    ],
    knock: [],
  },

  /* Bound notebook — covered spine, punched binding, ruled lines. */
  notebook: {
    field: [NOTEBOOK],
    knock: [
      dot(4.3, 3.5, 0.6),
      dot(4.3, 6.5, 0.6),
      dot(4.3, 9.5, 0.6),
      dot(4.3, 12.5, 0.6),
      stroke("M6.3 5.0h4.9M6.3 8.0h4.9M6.3 11.0h3.5", 1.5),
    ],
  },

  /* Archive — lidded box + zipper. */
  archive: {
    field: [BOX_LID, BOX_BODY],
    knock: [
      bar(7.72, 5.3, 0.56, 8.2, 0.28),
      bar(6.7, 5.7, 2.6, 1.5, 0.6),
      dot(8, 8.6, 0.62),
    ],
  },

  /* Desktop / data extras — each gets its own silhouette, never the paper fallback. */
  disk: {
    field: [DISK],
    knock: [bar(4.2, 5.45, 7.6, 0.9, 0.45), stroke("M8 7.2v1.7", 1.9), fill("M6.55 8.65 8 10.35 9.45 8.65Z")],
  },
  pkg: {
    field: [PACKAGE_BOX],
    knock: [stroke("M2.3 5.1 8 8.3l5.7-3.2", 1.45), stroke("M8 3.9v2.7", 1.9), fill("M6.55 6.35 8 8.2 9.45 6.35Z")],
  },
  db: {
    field: [DB_TOP, DB_BODY],
    knock: [bar(3.4, 8.05, 9.2, 0.75, 0.37), bar(3.4, 10.4, 9.2, 0.75, 0.37)],
  },
  /* Folders — tabbed silhouette, no page. */
  folder: { field: [FOLDER_CLOSED], openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT] },
  "folder-src": {
    field: [FOLDER_CLOSED],
    openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
    knock: [stroke("M6.95 8.75 5.35 10.15l1.6 1.4M9.05 8.75l1.6 1.4-1.6 1.4", 1.45)],
  },
  "folder-docs": {
    field: [FOLDER_CLOSED],
    openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
    knock: [stroke("M5.85 9h4.3M5.85 10.2h4.3M5.85 11.4h2.55", 1.4)],
  },
  "folder-assets": {
    field: [FOLDER_CLOSED],
    openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
    knock: [dot(9.95, 8.95, 0.75), fill("M5.05 11.9 7.15 9.1l1.2 1.6 1-1.3 1.55 2.5Z")],
  },
  "folder-package": {
    field: [FOLDER_CLOSED],
    openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
    knock: [
      stroke("M8 8.4 10.4 9.75v2.6L8 13.7l-2.4-1.35v-2.6Z", 1.35),
      stroke("M5.6 9.75 8 11.1l2.4-1.35M8 11.1v2.6", 1.3),
    ],
  },
  "folder-git": {
    field: [FOLDER_CLOSED],
    openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
    knock: [
      stroke("M6.6 9.2v2.6M6.6 10.2c1.2 0 1.65-.3 2.1-.9", 1.35),
      dot(6.6, 8.9, 0.65),
      dot(6.6, 12.3, 0.65),
      dot(9.35, 9.25, 0.65),
    ],
  },
  "folder-media": {
    field: [FOLDER_CLOSED],
    openField: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT],
    knock: [fill("M6.1 8.55 10 10.4 6.1 12.25Z")],
  },
} satisfies Record<string, GlyphDef>;

export type GlyphId = keyof typeof GLYPH_TABLE;
export const GLYPHS: Record<GlyphId, GlyphDef> = GLYPH_TABLE;
export const GLYPH_IDS = Object.keys(GLYPH_TABLE) as GlyphId[];

/* ─────────────────────────────────────────────────────────────────────────────
   Semantic colour tones — names only; values live in file-icons.css.
   ───────────────────────────────────────────────────────────────────────────── */

export type FileTone =
  | "ts" | "js" | "rust" | "py" | "go" | "code"
  | "md" | "text" | "pdf" | "notebook"
  | "json" | "yaml" | "toml" | "config" | "lock"
  | "style" | "html" | "image" | "svg"
  | "video" | "audio"
  | "doc" | "slides" | "sheet"
  | "patch" | "shell" | "git" | "archive" | "package"
  | "folder" | "muted";

export const TONE_IDS: readonly FileTone[] = [
  "ts", "js", "rust", "py", "go", "code", "md", "text", "pdf", "notebook",
  "json", "yaml", "toml", "config", "lock", "style", "html", "image", "svg",
  "video", "audio", "doc", "slides", "sheet",
  "patch", "shell", "git", "archive", "package", "folder", "muted",
];
