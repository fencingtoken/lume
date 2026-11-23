import { useId } from "react";
import { GLYPHS, type FileTone, type GlyphDef, type GlyphId, type GlyphKnock } from "./fileGlyphs";

export interface GlyphSvgProps {
  glyph: GlyphId;
  tone: FileTone;
  size?: number;
  expanded?: boolean;
  className?: string;
}

/**
 * Renders one glyph of the Lume file-type family.
 *
 * v3.1 draw model: object families are a filled silhouette (tone field) with a
 * masked knock-out; typographic families have no field at all — their marks are
 * painted directly in the tone. That is why Word is a blue W, not a blue page.
 *
 * Decorative by contract: the row/link owns the accessible name, so the SVG is
 * aria-hidden.
 */
export function GlyphSvg({ glyph, tone, size = 14, expanded = false, className }: GlyphSvgProps) {
  const def: GlyphDef = GLYPHS[glyph] ?? GLYPHS.file;
  const fields = expanded && def.openField ? def.openField : def.field;
  const knocks = def.knock ?? [];
  const marks = def.marks ?? [];
  const hasMask = knocks.length > 0;
  const rawId = useId();
  const maskId = "lume-fi-" + rawId.replace(/[^a-zA-Z0-9_-]/g, "");

  return (
    <svg
      className={"file-icon file-icon--" + tone + (className ? " " + className : "")}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-base={def.openField ? "folder" : "file"}
      data-glyph={glyph}
    >
      {hasMask ? (
        <defs>
          <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
            <rect x="0" y="0" width="16" height="16" fill="#fff" />
            {knocks.map((knock, index) => renderKnock(knock, index))}
          </mask>
        </defs>
      ) : null}
      {fields.map((d, index) => (
        <path
          key={"field-" + index}
          className="file-icon__field"
          d={d}
          fillRule="evenodd"
          mask={hasMask ? "url(#" + maskId + ")" : undefined}
        />
      ))}
      {marks.map((mark, index) => renderMark(mark, index))}
    </svg>
  );
}

/** One tone-coloured mark for fieldless typographic families. */
function renderMark(mark: GlyphKnock, index: number) {
  const key = "mark-" + index;
  const ink = mark.white ? "#fff" : "currentColor";
  const opacity = mark.opacity;
  if (mark.text) {
    return (
      <text
        key={key}
        className="file-icon__type"
        x={mark.x ?? 8}
        y={mark.y ?? 11.1}
        textAnchor="middle"
        fontSize={mark.size ?? 10.4}
        fill={ink}
        opacity={opacity}
      >
        {mark.text}
      </text>
    );
  }
  if (mark.rect) {
    return (
      <rect
        key={key}
        x={mark.rect.x}
        y={mark.rect.y}
        width={mark.rect.w}
        height={mark.rect.h}
        rx={mark.rect.rx ?? 0}
        fill={ink}
        opacity={opacity}
      />
    );
  }
  if (mark.circle) {
    return <circle key={key} cx={mark.circle.cx} cy={mark.circle.cy} r={mark.circle.r} fill={ink} opacity={opacity} />;
  }
  if (mark.d) {
    if (mark.weight) {
      return (
        <path
          key={key}
          d={mark.d}
          fill="none"
          stroke={ink}
          strokeWidth={mark.weight}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={opacity}
        />
      );
    }
    return <path key={key} d={mark.d} fill={ink} opacity={opacity} />;
  }
  return null;
}

/** One knock-out element: text, rect, circle, stroked path or filled path. */
function renderKnock(knock: GlyphKnock, index: number) {
  const key = "knock-" + index;
  if (knock.text) {
    return (
      <text
        key={key}
        className="file-icon__mono"
        x={knock.x ?? 8}
        y={knock.y ?? 10.9}
        textAnchor="middle"
        fontSize={knock.size ?? 6.4}
        fill="#000"
      >
        {knock.text}
      </text>
    );
  }
  if (knock.rect) {
    return (
      <rect
        key={key}
        x={knock.rect.x}
        y={knock.rect.y}
        width={knock.rect.w}
        height={knock.rect.h}
        rx={knock.rect.rx ?? 0}
        fill="#000"
      />
    );
  }
  if (knock.circle) {
    return <circle key={key} cx={knock.circle.cx} cy={knock.circle.cy} r={knock.circle.r} fill="#000" />;
  }
  if (knock.d) {
    if (knock.weight) {
      return (
        <path
          key={key}
          d={knock.d}
          fill="none"
          stroke="#000"
          strokeWidth={knock.weight}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    }
    return <path key={key} d={knock.d} fill="#000" />;
  }
  return null;
}
