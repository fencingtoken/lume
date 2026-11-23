/** Helpers for the read-only ZIP archive viewer. */

export type ZipEntryKind = "text" | "image" | "binary";

const TEXT_EXTENSIONS = new Set([
  "txt",
  "text",
  "md",
  "markdown",
  "mdx",
  "rst",
  "json",
  "jsonc",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "properties",
  "env",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "graphql",
  "gql",
  "proto",
  "vue",
  "svelte",
  "astro",
  "lua",
  "dart",
  "ex",
  "exs",
  "erl",
  "clj",
  "hs",
  "scala",
  "r",
  "jl",
  "nim",
  "zig",
  "patch",
  "diff",
  "log",
  "lock",
  "gradle",
  "cmake",
  "tex",
  "srt",
  "vtt",
  "pem",
  "crt",
  "key",
]);

const TEXT_NAMES = new Set([
  "readme",
  "license",
  "licence",
  "changelog",
  "changes",
  "makefile",
  "dockerfile",
  "procfile",
  "gemfile",
  "rakefile",
  "authors",
  "notice",
  "todo",
]);

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "ico",
  "svg",
  "tif",
  "tiff",
]);

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
};

export function normalizeEntryPath(name: string): string {
  return name.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

export function kindForPath(path: string): ZipEntryKind {
  const extension = extensionOf(path);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (TEXT_EXTENSIONS.has(extension)) return "text";
  if (!extension && TEXT_NAMES.has(basenameOf(path).toLowerCase())) return "text";
  return "binary";
}

export function mimeForImage(path: string): string {
  return IMAGE_MIME[extensionOf(path)] ?? "application/octet-stream";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return bytes + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d)0$/, "$1") + " " + units[unit];
}

/** Cheap binary sniffing for entries that claim a text extension but hold bytes. */
export function isProbablyBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 4096);
  let control = 0;
  for (let index = 0; index < limit; index += 1) {
    const byte = bytes[index];
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return limit > 0 && control / limit > 0.1;
}

export function humanizeError(error: unknown, maxLength = 320): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  if (!trimmed) return "";
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength - 1) + "…" : trimmed;
}
