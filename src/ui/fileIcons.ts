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
// Go modules and workspaces are Go project files, not generic configuration.
const GO_NAMES = new Set(["go.mod", "go.work"]);
const PY_EXT = new Set(["py", "pyi", "pyw"]);
const GO_EXT = new Set(["go"]);
const CODE_EXT = new Set([
  "vue", "svelte", "astro", "rb", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "cxx", "hpp",
  "cs", "php", "lua", "dart", "ex", "exs", "erl", "clj", "cljs", "hs", "scala", "r", "jl", "nim",
  "zig", "sol", "proto", "graphql", "gql", "prisma", "tf", "hcl", "sql", "pl", "pm", "f90", "m",
  "vb", "fs", "fsx", "elm", "v", "asm", "groovy", "tex", "sty", "cls", "mm",
  "glsl", "hlsl", "wgsl", "vert", "frag", "cmake", "bzl", "nix", "dhall", "jsonnet", "libsonnet", "rego", "qml", "xaml",
  // Assembly, templates, snapshots and diagram sources are read as code.
  "s", "tmpl", "tpl", "gotmpl", "j2", "jinja", "jinja2", "njk", "hbs", "mustache", "ejs", "snap", "mmd", "nsh", "rc",
]);
const MD_EXT = new Set(["md", "markdown", "mdx", "mdown", "mkd", "mdoc", "rst", "adoc", "qmd", "rmd", "mdc"]);
const TEXT_EXT = new Set([
  "txt", "text", "log", "srt", "vtt", "nfo", "epub", "mobi", "azw3",
  "ics", "vcf", "eml", "bib", "strings",
  "out", "err", "stdout", "stderr", "golden",
]);
const JSON_EXT = new Set([
  "json", "jsonc", "json5", "jsonl", "ndjson", "webmanifest", "map", "tsbuildinfo", "har",
  "geojson", "topojson", "avsc",
]);
const YAML_EXT = new Set(["yaml", "yml"]);
const TOML_EXT = new Set(["toml"]);
const CONFIG_EXT = new Set([
  "ini", "env", "conf", "cfg", "properties", "plist", "xml", "editorconfig", "gitconfig",
  "npmrc", "nvmrc", "yarnrc", "prettierrc", "eslintrc", "babelrc", "stylelintrc",
  "pem", "crt", "cer", "csr", "der", "p12", "pfx", "mobileprovision", "entitlements", "xcscheme",
  "storyboard", "xib", "resx", "kml", "gpx", "desktop", "cabal", "mk", "ninja", "bazel",
  "code-workspace", "sublime-project", "pbxproj", "xcconfig", "gradle", "csproj", "sln", "iml", "vbproj", "props", "targets", "nuspec",
  "rels", "manifest", "in", "gyp", "gypi", "dockerfile", "makefile",
]);
const LOCK_EXT = new Set(["lock", "lockb"]);
const STYLE_EXT = new Set(["css", "scss", "sass", "less", "styl", "pcss"]);
const HTML_EXT = new Set(["html", "htm", "xhtml"]);
const IMAGE_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "tif", "tiff", "heic", "raw",
  "psd", "ai", "sketch", "fig", "xd", "afdesign", "indd",
  "jxl", "heif", "icns", "cur", "stl", "glb", "gltf", "fbx", "blend", "dwg", "obj",
]);
const SVG_EXT = new Set(["svg", "svgz"]);
const PATCH_EXT = new Set(["patch", "diff", "rej"]);
const SHELL_EXT = new Set(["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "bats"]);
const ARCHIVE_EXT = new Set([
  "zip", "zipx", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst",
  "jar", "war", "nupkg", "cab", "arj", "lz4", "lz", "lzma", "asar", "crx", "cbz", "cbr",
  "xpi", "txz", "tbz2", "tzst",
]);
const DISK_EXT = new Set(["dmg", "iso", "img", "vhd", "vhdx", "vmdk", "qcow2"]);
const PKG_EXT = new Set(["pkg", "mpkg", "exe", "msi", "msix", "msixbundle", "app", "appx", "apk", "aab", "ipa", "deb", "rpm", "xip"]);
const DB_EXT = new Set(["db", "sqlite", "sqlite2", "sqlite3", "mdb", "accdb", "duckdb", "sqlite-wal", "sqlite-shm", "db-wal", "db-shm"]);
const FONT_EXT = new Set(["woff", "woff2", "ttf", "otf", "ttc", "otc", "eot", "pfb", "pfa", "pfm", "afm"]);
const BINARY_EXT = new Set([
  "dll", "so", "dylib", "a", "lib", "o", "class", "pyc", "wasm", "node", "syso", "elf", "bin", "pack", "bcmap",
  "onnx", "pt", "pth", "ckpt", "safetensors", "pkl", "pickle", "h5", "hdf5", "tflite", "mlmodel", "gguf", "msgpack",
]);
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
  "csv", "tsv", "parquet", "avro", "orc",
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
  "composer.lock", "poetry.lock", "uv.lock", "flake.lock", "bun.lockb", "go.sum", "go.work.sum",
  "pipfile.lock", "package.resolved", "mix.lock", "pubspec.lock", "podfile.lock",
]);

const GIT_NAMES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".gitkeep", ".gitconfig", "codeowners",
  ".mailmap", ".git-blame-ignore-revs",
]);

const CONFIG_NAMES = new Set([
  "dockerfile", "containerfile", "makefile", "justfile", "procfile", "cmakelists.txt",
  ".editorconfig", ".npmrc", ".nvmrc", ".prettierrc", ".eslintrc", ".babelrc", ".dockerignore",
  "gemfile", "rakefile", "podfile", "brewfile", "vagrantfile", "jenkinsfile", "pipfile", "caddyfile",
  "taskfile", "tiltfile", "earthfile", "meson.build", "build", "workspace",
  ".python-version", ".node-version", ".ruby-version", ".java-version", ".tool-versions", ".envrc",
]);

// Plain-text project documents that are usually written without an extension.
const TEXT_NAMES = new Set([
  "notice", "patents", "authors", "contributors", "copying", "changelog", "changes", "history",
  "version", "todo", "maintainers", "owners", "manifest.in",
]);

// Suffixes that wrap another file type: config.json.example, app.yaml.template.
const WRAPPER_EXT = new Set(["example", "sample", "template", "dist", "orig", "bak", "old", "tmp"]);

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

  if (GO_NAMES.has(lower)) return spec("go", "go");
  if (LOCK_NAMES.has(lower)) return spec("lock", "lock");
  if (GIT_NAMES.has(lower)) return spec("git", "git");
  if (CONFIG_NAMES.has(lower)) return spec("config", "config");
  if (TEXT_NAMES.has(lower)) return spec("text", "text");
  const named = NAME_SPECIALS[lower];
  if (named) return spec(named[0], named[1]);
  // .env.production, .env.staging, …
  if (lower.startsWith(".env.")) return spec("config", "config");
  // Dockerfile.dev, backend.Dockerfile, CNAP-Dockerfile, Makefile.am
  if (lower.startsWith("dockerfile") || lower.endsWith("dockerfile") || lower.startsWith("makefile")) {
    return spec("config", "config");
  }
  // Tool dotfiles: .eslintignore, .prettierignore, .swcrc, .browserslistrc, .vimrc
  if (lower.startsWith(".") && lower.indexOf(".", 1) < 0 && (lower.endsWith("ignore") || lower.endsWith("rc"))) {
    return spec("config", "config");
  }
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
  if (ext === "pdf" || ext === "ps" || ext === "eps") return spec("pdf", "pdf");
  if (VIDEO_EXT.has(ext)) return spec("video", "video");
  if (AUDIO_EXT.has(ext)) return spec("audio", "audio");
  if (DOC_EXT.has(ext)) return spec("doc", "doc");
  if (SLIDES_EXT.has(ext)) return spec("slides", "slides");
  if (SHEET_EXT.has(ext)) return spec("sheet", "sheet");
  if (DISK_EXT.has(ext)) return spec("disk", "archive");
  if (PKG_EXT.has(ext)) return spec("pkg", "package");
  if (DB_EXT.has(ext)) return spec("db", "sheet");
  if (FONT_EXT.has(ext)) return spec("font", "image");
  if (ARCHIVE_EXT.has(ext)) return spec("archive", "archive");
  if (BINARY_EXT.has(ext)) return spec("package", "package");
  if (SHELL_EXT.has(ext)) return spec("shell", "shell");
  if (STYLE_EXT.has(ext)) return spec("style", "style");
  if (HTML_EXT.has(ext)) return spec("html", "html");
  if (CONFIG_EXT.has(ext)) return spec("config", "config");
  if (TEXT_EXT.has(ext)) return spec("text", "text");
  if (CODE_EXT.has(ext)) return spec("code", "code");
  if (WRAPPER_EXT.has(ext)) {
    const inner = lower.slice(0, lower.length - ext.length - 1);
    if (inner && extensionOf(inner)) return fileSpec(inner);
  }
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