import type { CodeSymbol, CodeSymbolKind } from "./types";
import { extOf } from "./shared";

// Line-based regex outline for languages without a dedicated parser, plus
// the coarse local and cross-file declaration lookups.

interface Rule {
  regex: RegExp;
  kind: CodeSymbolKind | ((match: RegExpExecArray) => CodeSymbolKind);
  nameGroup?: number;
  methodWhenIndented?: boolean;
}

function rulesFor(path: string): Rule[] {
  const ext = extOf(path);
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].includes(ext)) {
    return [
      {
        regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
        kind: "function",
      },
      { regex: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
      { regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: "interface" },
      { regex: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, kind: "type" },
      { regex: /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: "enum" },
      { regex: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: "variable" },
      {
        regex: /^\s{2,}(?:(?:public|private|protected|static|async|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{/,
        kind: "method",
        methodWhenIndented: true,
      },
    ];
  }
  if (ext === "rs") {
    return [
      {
        regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
        kind: (match) => (indentOf(match[0]) > 0 ? "method" : "function"),
      },
      {
        regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_]\w*)/,
        kind: (match) =>
          match[0].includes("trait")
            ? "interface"
            : match[0].includes("enum")
              ? "enum"
              : match[0].includes("struct")
                ? "struct"
                : "type",
      },
      {
        regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_]\w*)/,
        kind: "constant",
      },
    ];
  }
  if (ext === "java") return JAVA_RULES;
  if (ext === "go") {
    // Fallback only: go_outline owns the real outline in the app. These rules
    // keep browser preview and same-file definition fallback useful.
    return [
      { regex: /^\s*func\s+\([^)]*\)\s*([A-Za-z_]\w*)/, kind: "method" },
      { regex: /^\s*func\s+([A-Za-z_]\w*)/, kind: "function" },
      {
        regex: /^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)/,
        nameGroup: 1,
        kind: (match) => (match[2] === "struct" ? "struct" : "interface"),
      },
      { regex: /^\s*type\s+([A-Za-z_]\w*)/, kind: "type" },
      { regex: /^\s*var\s+([A-Za-z_]\w*)/, kind: "variable" },
      { regex: /^\s*const\s+([A-Za-z_]\w*)/, kind: "constant" },
    ];
  }
  if (["kt", "kts", "cs", "swift"].includes(ext)) {
    return [
      {
        regex: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|open|override|async)\s+)*(?:class|interface|enum|struct|object)\s+([A-Za-z_]\w*)/,
        kind: "type",
      },
      {
        regex: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|open|override|async|suspend)\s+)+(?:[\w<>\[\],.?]+\s+)?([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|=>)/,
        kind: "method",
      },
    ];
  }
  if (["c", "h", "cc", "cpp", "cxx", "hpp", "hh"].includes(ext)) {
    return [
      {
        regex: /^\s*(?:class|struct|enum|union)\s+([A-Za-z_]\w*)/,
        kind: (match) =>
          match[0].includes("class") ? "class" : match[0].includes("struct") ? "struct" : "type",
      },
      {
        regex: /^\s*(?:[\w:*&<>\[\]]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|$)/,
        kind: "function",
      },
    ];
  }
  return [
    { regex: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, kind: "function" },
    { regex: /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
    { regex: /^\s*def\s+([A-Za-z_]\w*)/, kind: "function" },
  ];
}

// Java: annotations and modifiers before the declaration.
const JAVA_ANNOTATIONS = String.raw`(?:@[\w$.]+(?:\([^)]*\))?\s+)*`;
const JAVA_MODIFIERS =
  String.raw`(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed|strictfp|synchronized|native|default|transient|volatile)\s+)*`;
/** A Java type as written: primitive / void, or an uppercase (optionally qualified) name with arguments and dims. */
const JAVA_TYPE = String.raw`(?:[A-Z][\w$]*(?:\.[A-Z][\w$]*)*(?:<[^()]*>)?|void|boolean|byte|char|short|int|long|float|double|var)(?:\[\])*`;
const JAVA_TYPE_PARAMS = String.raw`(?:<[^()]*>\s*)?`;

const JAVA_RULES: Rule[] = [
  {
    regex: new RegExp(
      String.raw`^\s*` + JAVA_ANNOTATIONS + JAVA_MODIFIERS + String.raw`(class|interface|enum|record|@interface)\s+([A-Za-z_$][\w$]*)`,
    ),
    nameGroup: 2,
    kind: (match) => (match[1] === "enum" ? "enum" : match[1] === "class" || match[1] === "record" ? "class" : "interface"),
  },
  {
    // Methods with or without modifiers, generic methods (<T> T get()).
    regex: new RegExp(
      String.raw`^\s+` + JAVA_ANNOTATIONS + JAVA_MODIFIERS + JAVA_TYPE_PARAMS + JAVA_TYPE + String.raw`\s+([A-Za-z_$][\w$]*)\s*\(`,
    ),
    kind: "method",
  },
  {
    // Constructors: an uppercase name right after the modifiers, not a call statement.
    regex: new RegExp(String.raw`^\s+` + JAVA_ANNOTATIONS + JAVA_MODIFIERS + JAVA_TYPE_PARAMS + String.raw`([A-Z][\w$]*)\s*\([^;]*$`),
    kind: "method",
  },
];

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function isCommentLine(line: string): boolean {
  const text = line.trimStart();
  return (
    text.startsWith("//") ||
    text.startsWith("#") ||
    text.startsWith("/*") ||
    text.startsWith("*") ||
    text.startsWith("--") ||
    text.startsWith("<!--")
  );
}

export function extractGenericSymbols(path: string, text: string): CodeSymbol[] {
  const rules = rulesFor(path);
  const symbols: CodeSymbol[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || isCommentLine(line)) continue;
    for (const rule of rules) {
      rule.regex.lastIndex = 0;
      const match = rule.regex.exec(line);
      if (!match) continue;
      const name = match[rule.nameGroup ?? 1];
      if (!name) continue;
      const kind = typeof rule.kind === "function" ? rule.kind(match) : rule.kind;
      const key = kind + ":" + name + ":" + (index + 1);
      if (seen.has(key)) continue;
      seen.add(key);
      const column = line.indexOf(name) + 1;
      symbols.push({
        id: key,
        name,
        kind,
        line: index + 1,
        column,
        depth: Math.max(0, Math.floor(indentOf(line) / 2)),
      });
      break;
    }
  }
  return symbols;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Find the nearest local declaration of `name` before the clicked line. */
export function findLocalDeclaration(
  path: string,
  text: string,
  name: string,
  atLine: number,
): number | null {
  const ext = extOf(path);
  const escaped = escapeRegex(name);
  const patterns: RegExp[] = [];
  if (ext === "go") {
    patterns.push(
      new RegExp("^\\s*(?:var|const)\\s+" + escaped + "\\b"),
      new RegExp("^\\s*" + escaped + "\\s*,") ,
      new RegExp("^\\s*" + escaped + "\\s*:="),
      new RegExp("\\([^)]*\\b" + escaped + "\\s+[A-Za-z_*\\[]"),
    );
  } else if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].includes(ext)) {
    patterns.push(
      new RegExp("^\\s*(?:const|let|var)\\s+" + escaped + "\\b"),
      new RegExp("^\\s*(?:async\\s+)?function\\s+" + escaped + "\\b"),
      new RegExp("^\\s*(?:class|interface|type|enum)\\s+" + escaped + "\\b"),
      new RegExp("\\([^)]*\\b" + escaped + "\\s*:"),
    );
  } else if (ext === "py") {
    patterns.push(
      new RegExp("^\\s*" + escaped + "\\s*="),
      new RegExp("^\\s*(?:async\\s+)?def\\s+" + escaped + "\\b"),
      new RegExp("^\\s*class\\s+" + escaped + "\\b"),
      new RegExp("^\\s*" + escaped + "\\s*,"),
    );
  }
  if (patterns.length === 0) return null;
  const goDeclares = (line: string): boolean => {
    if (ext !== "go") return false;
    const code = line.split("//")[0];
    const assign = code.indexOf(":=");
    const candidate = (assign >= 0 ? code.slice(0, assign) : code.replace(/^\s*(?:var|const)\s+/, ""))
      .replace(/^\s*(?:if|for|switch|case)\s+/, "")
      .replace(/[()]/g, "");
    return candidate
      .split(",")
      .map((part) => part.trim().split(/\s+/)[0])
      .includes(name);
  };
  const lines = text.split(/\r?\n/);
  const limit = Math.min(atLine - 1, lines.length);
  for (let index = limit - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.trim() || isCommentLine(line)) continue;
    if (goDeclares(line) || patterns.some((pattern) => pattern.test(line))) return index + 1;
    // Do not resolve a local across a function boundary.
    if (ext === "go" && /^\s*func\s/.test(line)) break;
  }
  return null;
}

/** A coarse declaration pattern used for cross-file definition search. */
export function declarationPattern(path: string, name: string): string {
  const escaped = escapeRegex(name);
  const ext = extOf(path);
  if (ext === "go") {
    return "^(?:func\\s+(?:\\([^)]*\\)\\s*)?" + escaped + "\\b)|^(?:type|var|const)\\s+" + escaped + "\\b";
  }
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].includes(ext)) {
    return "^(?:\\s*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function|class|interface|type|enum|const|let|var)\\s+" + escaped + "\\b";
  }
  if (ext === "py") {
    return "^\\s*(?:async\\s+)?(?:def|class)\\s+" + escaped + "\\b|^" + escaped + "\\s*(?::[^=]+)?=";
  }
  if (ext === "java") {
    // Rust regex syntax (the native search): no lookaround.
    const head = "^\\s*" + JAVA_ANNOTATIONS + JAVA_MODIFIERS;
    const alternatives = [
      "(?:class|interface|enum|record|@interface)\\s+" + escaped + "\\b",
      JAVA_TYPE_PARAMS + JAVA_TYPE + "\\s+" + escaped + "\\s*(?:\\(|=|;|,)",
    ];
    if (/^[A-Z]/.test(name)) alternatives.push(JAVA_TYPE_PARAMS + escaped + "\\s*\\([^;]*$");
    if (/^[A-Z][A-Z0-9_]*$/.test(name)) alternatives.push(escaped + "\\s*(?:\\(|,|;|\\{|$)");
    return head + "(?:" + alternatives.join("|") + ")";
  }
  if (ext === "rs") {
    return "^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait|type|const|static)\\s+" + escaped + "\\b";
  }
  return "\\b" + escaped + "\\b";
}

/** File filter for the cross-file declaration search: same-language files for Go and Java. */
export function declarationInclude(path: string): string | null {
  const ext = extOf(path);
  if (ext === "go") return "*.go";
  if (ext === "java") return "*.java";
  return null;
}

export function isCodeSymbolPath(path: string): boolean {
  const ext = extOf(path);
  return !["md", "markdown", "mdx", "json", "jsonc", "jsonl", "ndjson", "csv", "tsv", "ipynb", "pdf", "docx", "pptx", "xlsx", "xls", "xlsm", "zip", "patch", "diff", "png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp", "ico", "mp4", "mov", "webm", "mp3", "wav", "flac", "ogg", "m4a"].includes(ext);
}
