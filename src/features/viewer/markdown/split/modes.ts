/**
 * Markdown view modes. "rendered" is the read-only preview, "split" shows the
 * editor next to a live preview, "edit" is the editor alone. The old read-only
 * "source" mode merged into "edit" (read-only when text editing is disabled).
 */
export type MarkdownViewMode = "rendered" | "split" | "edit";

/** Maps a remembered or configured mode (including the legacy "source"). */
export function normalizeMode(value: string | null | undefined): MarkdownViewMode | null {
  if (value === "rendered" || value === "preview") return "rendered";
  if (value === "split") return "split";
  if (value === "edit" || value === "source") return "edit";
  return null;
}

/** True when the mode shows the CodeMirror editor. */
export const showsEditor = (mode: MarkdownViewMode) => mode !== "rendered";

/** True when the mode shows the rendered preview. */
export const showsPreview = (mode: MarkdownViewMode) => mode !== "edit";
