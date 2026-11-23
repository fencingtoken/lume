export type ViewerKind =
  | "markdown"
  | "code"
  | "image"
  | "html"
  | "notebook"
  | "patch"
  | "pdf"
  | "unsupported";

const MARKDOWN = new Set(["md", "markdown", "mdx", "mdown", "mkd"]);
const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg", "tif", "tiff"]);
const HTML = new Set(["html", "htm"]);
const PATCH = new Set(["patch", "diff"]);
const NOTEBOOK = new Set(["ipynb"]);
const PDF = new Set(["pdf"]);

export function viewerKindForPath(path: string): ViewerKind {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (MARKDOWN.has(ext)) return "markdown";
  if (IMAGE.has(ext)) return "image";
  if (HTML.has(ext)) return "html";
  if (PATCH.has(ext)) return "patch";
  if (NOTEBOOK.has(ext)) return "notebook";
  if (PDF.has(ext)) return "pdf";
  if (!ext) return "code";
  return "code";
}

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript React",
  js: "JavaScript",
  jsx: "JavaScript React",
  mjs: "JavaScript",
  cjs: "JavaScript",
  rs: "Rust",
  go: "Go",
  py: "Python",
  rb: "Ruby",
  java: "Java",
  kt: "Kotlin",
  swift: "Swift",
  c: "C",
  h: "C Header",
  cpp: "C++",
  cc: "C++",
  hpp: "C++ Header",
  cs: "C#",
  php: "PHP",
  sh: "Shell",
  bash: "Bash",
  zsh: "Zsh",
  fish: "Fish",
  ps1: "PowerShell",
  sql: "SQL",
  json: "JSON",
  jsonc: "JSON with Comments",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  ini: "INI",
  env: "Env",
  xml: "XML",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  md: "Markdown",
  markdown: "Markdown",
  mdx: "MDX",
  ipynb: "Notebook",
  patch: "Patch",
  diff: "Diff",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
  vue: "Vue",
  svelte: "Svelte",
  astro: "Astro",
  graphql: "GraphQL",
  prisma: "Prisma",
  proto: "Protobuf",
  lua: "Lua",
  dart: "Dart",
  ex: "Elixir",
  exs: "Elixir",
  erl: "Erlang",
  clj: "Clojure",
  hs: "Haskell",
  scala: "Scala",
  r: "R",
  jl: "Julia",
  nim: "Nim",
  zig: "Zig",
  txt: "Plain Text",
  log: "Log",
  csv: "CSV",
  tsv: "TSV",
  lock: "Lockfile",
};

export function languageLabelForPath(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name === "dockerfile") return "Dockerfile";
  if (name === "makefile") return "Makefile";
  if (name === "cargo.toml") return "Cargo";
  if (name === "package.json") return "npm manifest";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return LANGUAGE_LABELS[ext] ?? (ext ? ext.toUpperCase() : "Text");
}

export function isMarkdownPath(path: string): boolean {
  return viewerKindForPath(path) === "markdown";
}
