import { createElement, type ReactElement } from "react";
import { GlyphSvg } from "@/assets/icons/GlyphSvg";
import type { FileTone, GlyphId } from "@/assets/icons/fileGlyphs";

/**
 * Lume's per-type icon mapping.
 *
 * One file type → one glyph + one semantic tone, everywhere: explorer tree,
 * tabs, search result headers and quick open all resolve through
 * `fileIconFor`, so the same file never shows two different icons.
 *
 * Geometry lives in `src/assets/icons/fileGlyphs.ts`, colours in
 * `src/styles/file-icons.css`, the public React surface in
 * `src/ui/FileTypeIcon.tsx`.
 */

export type { FileTone, GlyphId };

/** Props understood by the compatibility icon renderer. */
export interface FileIconComponentProps {
  size?: number;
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
   Extension families
   ───────────────────────────────────────────────────────────────────────────── */

const TS_EXT = new Set(["ts", "tsx", "mts", "cts"]);
const JS_EXT = new Set(["js", "jsx", "mjs", "cjs"]);
const RUST_EXT = new Set(["rs"]);
const PY_EXT = new Set(["py", "pyi", "pyw"]);
const GO_EXT = new Set(["go"]);
const CODE_EXT = new Set([
  "vue", "svelte", "astro", "rb", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "cxx", "hpp",
  "cs", "php", "lua", "dart", "ex", "exs", "erl", "clj", "cljs", "hs", "scala", "r", "jl", "nim",
  "zig", "sol", "proto", "graphql", "gql", "prisma", "tf", "hcl", "sql", "pl", "pm", "f90", "m",
]);
const MD_EXT = new Set(["md", "markdown", "mdx", "mdown", "mkd", "mdoc"]);
const TEXT_EXT = new Set(["txt", "text", "log"]);
const DATA_EXT = new Set(["csv", "tsv"]);
const JSON_EXT = new Set(["json", "jsonc", "json5", "jsonl", "ndjson", "webmanifest"]);
const YAML_EXT = new Set(["yaml", "yml"]);
const TOML_EXT = new Set(["toml"]);
const CONFIG_EXT = new Set([
  "ini", "env", "conf", "cfg", "properties", "plist", "xml", "editorconfig", "gitconfig",
  "npmrc", "nvmrc", "yarnrc", "prettierrc", "eslintrc", "babelrc", "stylelintrc",
]);
const LOCK_EXT = new Set(["lock"]);
const STYLE_EXT = new Set(["css", "scss", "sass", "less", "styl", "pcss"]);
const HTML_EXT = new Set(["html", "htm", "xhtml"]);
const IMAGE_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "tif", "tiff", "heic", "raw",
]);
const SVG_EXT = new Set(["svg"]);
const PATCH_EXT = new Set(["patch", "diff", "rej"]);
const SHELL_EXT = new Set(["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"]);
const ARCHIVE_EXT = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst"]);
const VIDEO_EXT = new Set([
  "mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv", "wmv", "flv", "mpeg", "mpg", "3gp", "m2ts", "mts",
]);
const DOC_EXT = new Set([
  "doc", "docx", "docm", "dot", "dotx", "rtf", "pages", "odt", "ott",
]);
const SLIDES_EXT = new Set([
  "ppt", "pptx", "pptm", "pps", "ppsx", "pot", "potx", "key", "odp", "otp",
]);
const SHEET_EXT = new Set([
  "xls", "xlsx", "xlsm", "xlsb", "xlt", "xltx", "numbers", "ods", "ots",
]);
const AUDIO_EXT = new Set([
  "mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus", "aiff", "aif", "wma", "mid", "midi", "amr", "mka",
]);

function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const index = lower.lastIndexOf(".");
  return index > 0 ? lower.slice(index + 1) : "";
}

/* ─────────────────────────────────────────────────────────────────────────────
   Special file names
   ───────────────────────────────────────────────────────────────────────────── */

const LOCK_NAMES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock", "gemfile.lock",
  "composer.lock", "poetry.lock", "uv.lock", "flake.lock", "bun.lockb", "go.sum",
]);

const GIT_NAMES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".gitkeep", ".gitconfig", "codeowners",
]);

const CONFIG_NAMES = new Set([
  "dockerfile", "containerfile", "makefile", "justfile", "procfile", "cmakelists.txt",
  ".editorconfig", ".npmrc", ".nvmrc", ".prettierrc", ".eslintrc", ".babelrc", ".dockerignore",
]);

const NAME_SPECIALS: Record<string, readonly [GlyphId, FileTone]> = {
  ".env": ["config", "config"],
  ".env.local": ["config", "config"],
  ".env.example": ["config", "config"],
};

interface FolderSpec {
  glyph: GlyphId;
  tone: FileTone;
}

const FOLDER_DEFAULT: FolderSpec = { glyph: "folder", tone: "folder" };

const FOLDER_SPECIALS: Record<string, FolderSpec> = {
  ".git": { glyph: "folder-git", tone: "git" },
  src: { glyph: "folder-src", tone: "code" },
  source: { glyph: "folder-src", tone: "code" },
  sources: { glyph: "folder-src", tone: "code" },
  lib: { glyph: "folder-src", tone: "code" },
  docs: { glyph: "folder-docs", tone: "md" },
  doc: { glyph: "folder-docs", tone: "md" },
  documentation: { glyph: "folder-docs", tone: "md" },
  assets: { glyph: "folder-assets", tone: "image" },
  public: { glyph: "folder-assets", tone: "image" },
  static: { glyph: "folder-assets", tone: "image" },
  images: { glyph: "folder-assets", tone: "image" },
  img: { glyph: "folder-assets", tone: "image" },
  media: { glyph: "folder-media", tone: "video" },
  videos: { glyph: "folder-media", tone: "video" },
  movies: { glyph: "folder-media", tone: "video" },
  music: { glyph: "folder-media", tone: "video" },
  audio: { glyph: "folder-media", tone: "video" },
  sounds: { glyph: "folder-media", tone: "video" },
  node_modules: { glyph: "folder-package", tone: "muted" },
};

/* ─────────────────────────────────────────────────────────────────────────────
   Resolution
   ───────────────────────────────────────────────────────────────────────────── */

const specCache = new Map<string, FileIconSpec>();

function spec(glyph: GlyphId, tone: FileTone): FileIconSpec {
  const key = glyph + ":" + tone;
  const cached = specCache.get(key);
  if (cached) return cached;
  const Icon: FileIconComponent = (props) =>
    createElement(GlyphSvg, {
      glyph,
      tone,
      size: props.size ?? 14,
      className: props.className,
    });
  Icon.displayName = "FileIcon(" + key + ")";
  const created: FileIconSpec = { glyph, tone, Icon };
  specCache.set(key, created);
  return created;
}

function fileSpec(name: string): FileIconSpec {
  const lower = name.toLowerCase();

  if (LOCK_NAMES.has(lower)) return spec("lock", "lock");
  if (GIT_NAMES.has(lower)) return spec("git", "git");
  if (CONFIG_NAMES.has(lower)) return spec("config", "config");
  const named = NAME_SPECIALS[lower];
  if (named) return spec(named[0], named[1]);
  if (lower.startsWith("dockerfile") || lower.startsWith("makefile")) return spec("config", "config");
  if (lower.startsWith("readme") && !MD_EXT.has(extensionOf(lower))) {
    // A bare README is prose; markdown READMEs already resolve to the md family.
    return spec("text", "md");
  }
  if (lower.startsWith("license") || lower.startsWith("licence")) {
    return spec("text", "text");
  }

  const ext = extensionOf(lower);
  if (TS_EXT.has(ext)) return spec("ts", "ts");
  if (JS_EXT.has(ext)) return spec("js", "js");
  if (RUST_EXT.has(ext)) return spec("rust", "rust");
  if (PY_EXT.has(ext)) return spec("py", "py");
  if (GO_EXT.has(ext)) return spec("go", "go");
  if (MD_EXT.has(ext)) return spec("md", "md");
  if (JSON_EXT.has(ext)) return spec("json", "json");
  if (YAML_EXT.has(ext)) return spec("yaml", "yaml");
  if (TOML_EXT.has(ext)) return spec("toml", "toml");
  if (LOCK_EXT.has(ext)) return spec("lock", "lock");
  if (PATCH_EXT.has(ext)) return spec("patch", "patch");
  if (ext === "ipynb") return spec("notebook", "notebook");
  if (SVG_EXT.has(ext)) return spec("svg", "svg");
  if (IMAGE_EXT.has(ext)) return spec("image", "image");
  if (ext === "pdf") return spec("pdf", "pdf");
  if (VIDEO_EXT.has(ext)) return spec("video", "video");
  if (AUDIO_EXT.has(ext)) return spec("audio", "audio");
  if (DOC_EXT.has(ext)) return spec("doc", "doc");
  if (SLIDES_EXT.has(ext)) return spec("slides", "slides");
  if (SHEET_EXT.has(ext)) return spec("sheet", "sheet");
  if (ARCHIVE_EXT.has(ext)) return spec("archive", "archive");
  if (SHELL_EXT.has(ext)) return spec("shell", "shell");
  if (STYLE_EXT.has(ext)) return spec("style", "style");
  if (HTML_EXT.has(ext)) return spec("html", "html");
  if (CONFIG_EXT.has(ext)) return spec("config", "config");
  if (DATA_EXT.has(ext)) return spec("text", "json");
  if (TEXT_EXT.has(ext)) return spec("text", "text");
  if (CODE_EXT.has(ext)) return spec("code", "code");
  return spec("file", "muted");
}

/**
 * Resolve the glyph + tone for a name. `isDir` switches to the folder family;
 * `expanded` only matters for folders (the renderer picks closed/open).
 */
export function fileIconFor(name: string, isDir: boolean, _expanded?: boolean): FileIconSpec {
  if (isDir) {
    const folder = FOLDER_SPECIALS[name.toLowerCase()] ?? FOLDER_DEFAULT;
    return spec(folder.glyph, folder.tone);
  }
  return fileSpec(name);
}