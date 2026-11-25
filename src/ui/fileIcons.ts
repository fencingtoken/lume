import { createElement, type ReactElement } from "react";
import { GlyphSvg } from "@/assets/icons/GlyphSvg";
import type { FileTone, GlyphId } from "@/assets/icons/fileGlyphs";
import { resolveFileIcon } from "@/ui/fileIconMap";

/**
 * Lume's per-type icon mapping.
 *
 * One file type → one glyph + one semantic tone, everywhere: explorer tree,
 * tabs, search result headers and quick open all resolve through
 * `fileIconFor`, so the same file never shows two different icons.
 *
 * The mapping itself is pure data in `src/ui/fileIconMap.ts`; this module adds
 * the compat `Icon` renderer. Geometry lives in `src/assets/icons/fileGlyphs.ts`,
 * colours in `src/styles/file-icons.css`, the public React surface in
 * `src/ui/FileTypeIcon.tsx`.
 */

export type { FileTone, GlyphId };

/** Props understood by the compatibility icon renderer. */
export interface FileIconComponentProps {
  size?: number;
  /** Folder only: draw the open state (defaults to the spec's own state). */
  expanded?: boolean;
  /** Accepted for lucide-era call sites; the bespoke family uses a fixed hairline. */
  strokeWidth?: number;
  className?: string;
}

export interface FileIconComponent {
  (props: FileIconComponentProps): ReactElement;
  displayName?: string;
}

export interface FileIconSpec {
  glyph: GlyphId;
  tone: FileTone;
  /**
   * Compatibility renderer for call sites that still do
   * `const { Icon } = fileIconFor(...)`. New code should render
   * `<FileTypeIcon name=... />` instead.
   */
  Icon: FileIconComponent;
}

/* ─────────────────────────────────────────────────────────────────────────────
   Resolution
   ───────────────────────────────────────────────────────────────────────────── */

const specCache = new Map<string, FileIconSpec>();

function spec(glyph: GlyphId, tone: FileTone, expanded = false): FileIconSpec {
  const key = glyph + ":" + tone + (expanded ? ":open" : "");
  const cached = specCache.get(key);
  if (cached) return cached;
  const Icon: FileIconComponent = (props) =>
    createElement(GlyphSvg, {
      glyph,
      tone,
      size: props.size ?? 14,
      expanded: props.expanded ?? expanded,
      className: props.className,
    });
  Icon.displayName = "FileIcon(" + key + ")";
  const created: FileIconSpec = { glyph, tone, Icon };
  specCache.set(key, created);
  return created;
}

/**
 * Resolve the glyph + tone for a name. `isDir` switches to the folder family;
 * `expanded` only matters for folders: the compat `Icon` then draws the open
 * state (`<FileTypeIcon expanded>` passes it straight to the renderer).
 */
export function fileIconFor(name: string, isDir: boolean, expanded = false): FileIconSpec {
  const { glyph, tone } = resolveFileIcon(name, isDir);
  return spec(glyph, tone, isDir && expanded);
}
