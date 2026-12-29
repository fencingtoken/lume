/** Pure preview rules for the read-only ZIP archive viewer. */

import { extensionOf, type ZipEntryKind } from "./format";
import { jsonFlavorForPath, type JsonFlavor } from "../code/json/jsonFlavor";
import { parseJsonText, type JsonParseError } from "../code/json/jsonUtils";
import { buildJsonTree, type JsonTreeModel } from "../code/json/jsonTree";

/** Regular text entries up to 2 MiB are read and previewed in full. */
export const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;
/** Images keep a higher cap because decoded pixels need the raw bytes. */
export const IMAGE_PREVIEW_LIMIT = 24 * 1024 * 1024;
/**
 * Syntax highlighting runs highlight.js over the whole entry; above this size
 * the blocking cost outweighs the colouring, so the text stays plain.
 */
export const TEXT_HIGHLIGHT_LIMIT = 256 * 1024;

/** Extensions highlight.js/common can actually colour (aliases from highlight.ts). */
const HIGHLIGHT_EXTENSIONS = new Set([
  "json",
  "jsonc",
  "json5",
  "yaml",
  "yml",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "py",
  "rb",
  "php",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "swift",
  "cs",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "vue",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "md",
  "markdown",
  "mdx",
  "diff",
  "patch",
  "graphql",
  "gql",
  "lua",
  "r",
]);

/** highlight.js language label for an entry, or null when it stays plain. */
export function highlightLanguageForPath(path: string): string | null {
  const extension = extensionOf(path);
  return HIGHLIGHT_EXTENSIONS.has(extension) ? extension : null;
}

/** Known language and small enough to colour without blocking the preview. */
export function shouldHighlightText(path: string, text: string): boolean {
  return text.length <= TEXT_HIGHLIGHT_LIMIT && highlightLanguageForPath(path) !== null;
}

/** The size cap that applies to an entry's preview. */
export function previewLimitForKind(kind: ZipEntryKind): number {
  return kind === "image" ? IMAGE_PREVIEW_LIMIT : TEXT_PREVIEW_LIMIT;
}

export type ZipJsonPreview =
  | { status: "not-json" }
  | { status: "invalid"; flavor: JsonFlavor; error: JsonParseError }
  | { status: "valid"; flavor: JsonFlavor; model: JsonTreeModel };

/** Parses .json/.jsonc text for the tree view; other extensions stay raw. */
export function parseZipJsonFor(path: string, text: string): ZipJsonPreview {
  const flavor = jsonFlavorForPath(path);
  if (!flavor) return { status: "not-json" };
  const parsed = parseJsonText(text, flavor);
  if (!parsed.ok) return { status: "invalid", flavor, error: parsed.error };
  return { status: "valid", flavor, model: buildJsonTree(parsed.value) };
}
