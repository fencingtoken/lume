import {
  File,
  FileCode,
  FileCog,
  FileDiff,
  FileImage,
  FileJson,
  FileLock2,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  NotebookPen,
  Package,
  type LucideIcon,
} from "lucide-react";

export type FileTone =
  | "md"
  | "code"
  | "json"
  | "config"
  | "style"
  | "html"
  | "image"
  | "script"
  | "patch"
  | "notebook"
  | "pdf"
  | "archive"
  | "muted";

export interface FileIconSpec {
  Icon: LucideIcon;
  tone: FileTone;
}

const CODE_EXT = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "vue", "svelte", "astro",
  "rs", "go", "py", "rb", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "cxx", "hpp",
  "cs", "php", "lua", "dart", "ex", "exs", "erl", "clj", "hs", "scala", "r", "jl", "nim",
  "zig", "sol", "proto", "graphql", "gql", "prisma", "tf",
]);

const SCRIPT_EXT = new Set(["sh", "bash", "zsh", "fish", "ps1", "bat", "cmd"]);
const JSON_EXT = new Set(["json", "jsonc", "json5", "lock"]);
const CONFIG_EXT = new Set(["yaml", "yml", "toml", "ini", "env", "conf", "cfg", "properties", "plist", "xml"]);
const STYLE_EXT = new Set(["css", "scss", "sass", "less", "styl", "pcss"]);
const HTML_EXT = new Set(["html", "htm", "xhtml"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "tif", "tiff", "heic"]);
const MD_EXT = new Set(["md", "markdown", "mdx", "mdown", "mkd", "mdoc"]);
const PATCH_EXT = new Set(["patch", "diff"]);
const NOTEBOOK_EXT = new Set(["ipynb"]);
const SPREADSHEET_EXT = new Set(["csv", "tsv", "xlsx", "xls", "ods"]);
const ARCHIVE_EXT = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);

function extensionOf(name: string): string {
  const lower = name.toLowerCase();
  const index = lower.lastIndexOf(".");
  return index > 0 ? lower.slice(index + 1) : "";
}

const SPECIAL_NAMES: Record<string, FileIconSpec> = {
  "package.json": { Icon: Package, tone: "json" },
  "package-lock.json": { Icon: FileLock2, tone: "muted" },
  "pnpm-lock.yaml": { Icon: FileLock2, tone: "muted" },
  "yarn.lock": { Icon: FileLock2, tone: "muted" },
  "cargo.toml": { Icon: Package, tone: "json" },
  "cargo.lock": { Icon: FileLock2, tone: "muted" },
  "tauri.conf.json": { Icon: FileCog, tone: "config" },
  dockerfile: { Icon: FileCog, tone: "config" },
  makefile: { Icon: FileCog, tone: "config" },
  ".gitignore": { Icon: FileLock2, tone: "muted" },
  ".gitattributes": { Icon: FileLock2, tone: "muted" },
  ".editorconfig": { Icon: FileCog, tone: "config" },
  license: { Icon: FileText, tone: "muted" },
  readme: { Icon: FileText, tone: "md" },
};

export function fileIconFor(name: string, isDir: boolean, expanded: boolean): FileIconSpec {
  if (isDir) return { Icon: expanded ? FolderOpen : Folder, tone: "muted" };
  const lower = name.toLowerCase();
  const special = SPECIAL_NAMES[lower];
  if (special) return special;
  if (lower.startsWith("readme")) return { Icon: FileText, tone: "md" };
  if (lower.startsWith("license") || lower.startsWith("licence")) return { Icon: FileText, tone: "muted" };

  const ext = extensionOf(lower);
  if (MD_EXT.has(ext)) return { Icon: FileText, tone: "md" };
  if (PATCH_EXT.has(ext)) return { Icon: FileDiff, tone: "patch" };
  if (NOTEBOOK_EXT.has(ext)) return { Icon: NotebookPen, tone: "notebook" };
  if (IMAGE_EXT.has(ext)) return { Icon: FileImage, tone: "image" };
  if (ext === "pdf") return { Icon: FileText, tone: "pdf" };
  if (SPREADSHEET_EXT.has(ext)) return { Icon: FileSpreadsheet, tone: "code" };
  if (ARCHIVE_EXT.has(ext)) return { Icon: FileLock2, tone: "archive" };
  if (SCRIPT_EXT.has(ext)) return { Icon: FileTerminal, tone: "script" };
  if (STYLE_EXT.has(ext)) return { Icon: FileType, tone: "style" };
  if (HTML_EXT.has(ext)) return { Icon: FileCode, tone: "html" };
  if (JSON_EXT.has(ext)) return { Icon: FileJson, tone: "json" };
  if (CONFIG_EXT.has(ext)) return { Icon: FileCog, tone: "config" };
  if (CODE_EXT.has(ext)) return { Icon: FileCode, tone: "code" };
  if (ext === "txt" || ext === "log" || ext === "text") return { Icon: FileText, tone: "muted" };
  return { Icon: File, tone: "muted" };
}
