import { GLYPHS, OPEN_BADGE_TRANSFORM, type FileTone, type GlyphDef, type GlyphId, type GlyphMark } from "./fileGlyphs";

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
 * v4 draw model: every glyph is a list of marks painted in the tone
 * (`currentColor`) — W1/W2 outlines with round caps, small solid dots, or a
 * monogram set in the UI face. Brand marks (gopher, snakes, …) paint each part
 * with a per-tone token `--fi-<tone>-<n>` that has light and dark values.
 * Folders swap to their open outline when `expanded`, and their badge moves
 * onto the front flap.
 *
 * Decorative by contract: the row/link owns the accessible name, so the SVG is
 * aria-hidden.
 */
export function GlyphSvg({ glyph, tone, size = 14, expanded = false, className }: GlyphSvgProps) {
  const def: GlyphDef = GLYPHS[glyph] ?? GLYPHS.file;
  const isFolder = def.open !== undefined;
  const open = expanded && isFolder;
  const marks = open ? (def.open ?? def.marks) : def.marks;
  const badge = def.badge ?? [];

  return (
    <svg
      className={"file-icon file-icon--" + tone + (className ? " " + className : "")}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-base={isFolder ? "folder" : "file"}
      data-glyph={glyph}
      data-open={isFolder ? String(open) : undefined}
    >
      {marks.map((mark, index) => renderMark(mark, "m" + index, tone))}
      {badge.length > 0 ? (
        <g className="file-icon__badge" transform={open ? OPEN_BADGE_TRANSFORM : undefined}>
          {badge.map((mark, index) => renderMark(mark, "b" + index, tone))}
        </g>
      ) : null}
    </svg>
  );
}

function renderMark(mark: GlyphMark, key: string, tone: FileTone) {
  const ink = mark.paint ? "var(--fi-" + tone + "-" + mark.paint + ", currentColor)" : "currentColor";
  const paint = mark.weight
    ? { fill: "none", stroke: ink, strokeWidth: mark.weight, strokeLinecap: "round" as const, strokeLinejoin: "round" as const }
    : mark.edge
      ? {
          fill: ink,
          stroke: "var(--fi-" + tone + "-" + mark.edge.paint + ", transparent)",
          strokeWidth: mark.edge.width,
          strokeLinejoin: "round" as const,
          paintOrder: "stroke",
        }
      : { fill: ink };
  const shape = { ...paint, fillRule: mark.evenodd ? ("evenodd" as const) : undefined, transform: mark.transform };
  if (mark.text) {
    const x = mark.x ?? 8;
    const className =
      "file-icon__type" + (mark.squeeze ? " file-icon__type--condensed" : "") + (mark.paint ? " file-icon__type--logo" : "");
    return (
      <text
        key={key}
        className={className}
        x={x}
        y={mark.y ?? 11}
        textAnchor={mark.anchor ?? "middle"}
        fontSize={mark.size ?? 9.4}
        letterSpacing={(mark.tracking ?? -0.02) + "em"}
        transform={mark.squeeze ? "translate(" + x + " 0) scale(" + mark.squeeze + " 1) translate(" + -x + " 0)" : undefined}
        fill={ink}
      >
        {mark.text}
      </text>
    );
  }
  if (mark.rect) {
    const { x, y, w, h, rx } = mark.rect;
    return <rect key={key} x={x} y={y} width={w} height={h} rx={rx ?? 0} {...shape} />;
  }
  if (mark.circle) {
    return <circle key={key} cx={mark.circle.cx} cy={mark.circle.cy} r={mark.circle.r} {...shape} />;
  }
  if (mark.d) return <path key={key} d={mark.d} {...shape} />;
  return null;
}
