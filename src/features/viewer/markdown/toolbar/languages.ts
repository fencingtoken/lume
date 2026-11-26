import { languages } from "@codemirror/language-data";

export interface CodeLanguage {
  /** Display name from @codemirror/language-data. */
  name: string;
  /** Info string written after the fence. */
  tag: string;
  aliases: readonly string[];
}

/** Fence tags people actually type for these names. */
const TAG_OVERRIDE: Record<string, string> = {
  "C++": "cpp",
  "C#": "csharp",
  Shell: "bash",
  "Objective-C": "objc",
  "Objective-C++": "objc++",
  "F#": "fsharp",
  "Properties files": "ini",
};

/** Shown first, in this order. */
export const COMMON_LANGUAGES = [
  "TypeScript", "JavaScript", "Python", "Go", "Rust", "Java", "C", "C++", "C#", "Shell",
  "JSON", "YAML", "TOML", "HTML", "CSS", "SQL", "Markdown", "TSX", "JSX", "Kotlin", "Swift",
  "Ruby", "PHP", "diff", "Dockerfile",
];

function tagFor(name: string, alias: readonly string[]): string {
  if (TAG_OVERRIDE[name]) return TAG_OVERRIDE[name];
  const lower = name.toLowerCase();
  if (alias.includes(lower)) return lower;
  return alias[0] ?? lower.replace(/\s+/g, "-");
}

let all: CodeLanguage[] | null = null;

/** Every language-data language: common ones first, then the rest by name. */
export function codeLanguages(): CodeLanguage[] {
  if (all) return all;
  const list = languages.map((l) => ({ name: l.name, tag: tagFor(l.name, l.alias), aliases: l.alias }));
  const rank = (name: string) => {
    const i = COMMON_LANGUAGES.indexOf(name);
    return i < 0 ? COMMON_LANGUAGES.length : i;
  };
  all = list.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  return all;
}

export function isCommon(language: CodeLanguage): boolean {
  return COMMON_LANGUAGES.includes(language.name);
}

/** Filter by name, tag or alias; prefix matches rank above substring ones. */
export function filterLanguages(query: string, list = codeLanguages()): CodeLanguage[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  const score = (l: CodeLanguage) => {
    const keys = [l.name.toLowerCase(), l.tag, ...l.aliases];
    if (keys.some((k) => k === q)) return 0;
    if (keys.some((k) => k.startsWith(q))) return 1;
    if (keys.some((k) => k.includes(q))) return 2;
    return -1;
  };
  return list
    .map((l, i) => ({ l, s: score(l), i }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.l);
}

/** The language a fence tag names, if any. */
export function languageForTag(tag: string): CodeLanguage | null {
  const t = tag.trim().toLowerCase();
  if (!t) return null;
  return codeLanguages().find((l) => l.tag === t || l.aliases.includes(t) || l.name.toLowerCase() === t) ?? null;
}
