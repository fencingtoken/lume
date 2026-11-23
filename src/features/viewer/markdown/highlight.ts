import hljs from "highlight.js/lib/common";
import "./code-theme.css";

/**
 * highlight.js/common, themed through our own CSS mapping of `.hljs-*` classes
 * to the `--syn-*` design tokens. No highlight.js theme stylesheet is loaded.
 */

const ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  fish: "bash",
  ps1: "powershell",
  yml: "yaml",
  py: "python",
  rb: "ruby",
  md: "markdown",
  mdx: "markdown",
  rs: "rust",
  kt: "kotlin",
  kts: "kotlin",
  cs: "csharp",
  "c++": "cpp",
  "objective-c": "objectivec",
  objc: "objectivec",
  html: "xml",
  htm: "xml",
  svg: "xml",
  vue: "xml",
  toml: "ini",
  tomlc: "ini",
  cfg: "ini",
  conf: "ini",
  env: "ini",
  text: "plaintext",
  txt: "plaintext",
  plain: "plaintext",
  none: "plaintext",
  log: "plaintext",
  console: "plaintext",
  output: "plaintext",
  jsonc: "json",
  "json5": "json",
  h: "c",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  patch: "diff",
  golang: "go",
  graphqls: "graphql",
  make: "makefile",
  mk: "makefile",
  docker: "plaintext",
  dockerfile: "plaintext",
  tex: "plaintext",
  latex: "plaintext",
  csv: "plaintext",
  tsv: "plaintext",
  sqlite: "sql",
};

const LABELS: Record<string, string> = {
  bash: "Bash",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  diff: "Diff",
  go: "Go",
  graphql: "GraphQL",
  ini: "INI",
  java: "Java",
  javascript: "JavaScript",
  json: "JSON",
  kotlin: "Kotlin",
  less: "Less",
  lua: "Lua",
  makefile: "Makefile",
  markdown: "Markdown",
  objectivec: "Objective-C",
  perl: "Perl",
  php: "PHP",
  plaintext: "Text",
  python: "Python",
  r: "R",
  ruby: "Ruby",
  rust: "Rust",
  scss: "SCSS",
  shell: "Shell",
  sql: "SQL",
  swift: "Swift",
  typescript: "TypeScript",
  vbnet: "VB.NET",
  xml: "HTML",
  yaml: "YAML",
};

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** Canonical highlight.js language id for a fence label, or null when unknown. */
export function languageIdFor(lang: string): string | null {
  const normalized = lang.trim().toLowerCase();
  if (!normalized) return null;
  const candidate = ALIASES[normalized] ?? normalized;
  if (candidate === "plaintext") return null;
  return hljs.getLanguage(candidate) ? candidate : null;
}

/** Human label for a fence language ("ts" -> "TypeScript"). */
export function languageLabelFor(lang: string): string {
  const normalized = lang.trim().toLowerCase();
  if (!normalized) return "Text";
  const candidate = ALIASES[normalized] ?? normalized;
  if (LABELS[candidate]) return LABELS[candidate];
  if (LABELS[normalized]) return LABELS[normalized];
  return normalized.toUpperCase();
}

export function highlightCode(code: string, lang: string): string {
  const id = languageIdFor(lang);
  if (!id) return escapeHtml(code);
  try {
    return hljs.highlight(code, { language: id, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(code);
  }
}

/** Highlights a whole file (used by the markdown source view). */
export function highlightMarkdownSource(source: string): string {
  return highlightCode(source, "markdown");
}
