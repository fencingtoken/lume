import { GlyphSvg } from "@/assets/icons/GlyphSvg";
import { fileIconFor, type FileTone } from "@/ui/fileIcons";

export interface FileTypeIconProps {
  /** File or folder name; extension and special names drive the glyph. */
  name: string;
  /** Rendered square size in px. The family is tuned for 15–18 (tree 18, tabs 15). */
  size?: number;
  /** Override the semantic colour (rare). */
  tone?: FileTone;
  /** Render the folder family instead of a file family. */
  isDir?: boolean;
  /** Folder only: open/closed silhouette. */
  expanded?: boolean;
  className?: string;
}

/**
 * The one icon component for files and folders.
 *
 * v4 renders languages and data formats as letter monograms and everything
 * else as outline pictograms in one tone (see fileGlyphs.ts and GlyphSvg),
 * sized for the 18px tree and 15px tabs.
 *
 * ```tsx
 * <FileTypeIcon name="fileIcons.ts" size={18} />    // TS document
 * <FileTypeIcon name="src" isDir expanded size={18} />
 * ```
 *
 * The SVG is decorative (`aria-hidden`); the row or link that contains it must
 * carry the accessible name.
 */
export function FileTypeIcon({
  name,
  size = 14,
  tone,
  isDir = false,
  expanded = false,
  className,
}: FileTypeIconProps) {
  const spec = fileIconFor(name, isDir, expanded);
  return (
    <GlyphSvg
      glyph={spec.glyph}
      tone={tone ?? spec.tone}
      size={size}
      expanded={expanded}
      className={className}
    />
  );
}