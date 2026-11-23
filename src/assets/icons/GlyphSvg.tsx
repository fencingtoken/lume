import {
  FOLDER_FRAME,
  FOLDER_OPEN_BACK,
  FOLDER_OPEN_FRONT,
  GLYPHS,
  PAGE_FOLD,
  PAGE_FRAME,
  type FileTone,
  type GlyphDef,
  type GlyphId,
} from "./fileGlyphs";

export interface GlyphSvgProps {
  glyph: GlyphId;
  tone: FileTone;
  size?: number;
  expanded?: boolean;
  className?: string;
}

const DEFAULT_WEIGHT = 1.4;

interface Silhouette {
  frame: readonly string[];
  wash: readonly string[];
  fold?: string;
}

function silhouetteFor(def: GlyphDef, expanded: boolean): Silhouette {
  if (def.base === "page") {
    return { frame: [PAGE_FRAME], wash: [PAGE_FRAME], fold: PAGE_FOLD };
  }
  if (def.base === "folder") {
    return expanded
      ? { frame: [FOLDER_OPEN_BACK, FOLDER_OPEN_FRONT], wash: [FOLDER_OPEN_FRONT] }
      : { frame: [FOLDER_FRAME], wash: [FOLDER_FRAME] };
  }
  const frame = def.frame ?? [];
  return { frame, wash: def.wash ?? frame };
}

/**
 * Renders one glyph of the Lume file-type family. Decorative by contract: the
 * surrounding row/link carries the accessible name, so the SVG is aria-hidden.
 */
export function GlyphSvg({ glyph, tone, size = 14, expanded = false, className }: GlyphSvgProps) {
  const def = GLYPHS[glyph] ?? GLYPHS.file;
  const { frame, wash, fold } = silhouetteFor(def, expanded);
  return (
    <svg
      className={"file-icon file-icon--" + tone + (className ? " " + className : "")}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-base={def.base}
      data-glyph={glyph}
    >
      {wash.map((d, index) => (
        <path key={"wash-" + index} className="file-icon__wash" d={d} />
      ))}
      {frame.map((d, index) => (
        <path key={"frame-" + index} className="file-icon__frame" d={d} />
      ))}
      {fold ? <path className="file-icon__frame file-icon__fold" d={fold} /> : null}
      {(def.marks ?? []).map((part, index) => (
        <path
          key={"mark-" + index}
          className={part.solid ? "file-icon__solid" : "file-icon__mark"}
          d={part.d}
          strokeWidth={part.solid ? undefined : (part.weight ?? DEFAULT_WEIGHT)}
        />
      ))}
    </svg>
  );
}
