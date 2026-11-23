import { GlyphSvg } from "@/assets/icons/GlyphSvg";
import { fileIconFor, type FileTone } from "@/lib/fileIcons";

export interface FileTypeIconProps {
  /** File or folder name; extension and special names drive the glyph. */
  name: string;
  /** Rendered square size in px. The family is tuned for 13–16. */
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
 * ```tsx
 * <FileTypeIcon name="fileIcons.ts" />              // TypeScript mark
 * <FileTypeIcon name="src" isDir expanded />        // open source folder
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
