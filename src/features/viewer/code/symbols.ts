export type CodeSymbolKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "constant"
  | "module";

export interface CodeSymbol {
  id: string;
  name: string;
  kind: CodeSymbolKind;
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  /** Indentation depth for methods/variables inside a container. */
  depth: number;
}

interface Rule {
  regex: RegExp;
  kind: CodeSymbolKind | ((match: RegExpExecArray) => CodeSymbolKind);
  nameGroup?: number;
  methodWhenIndented?: boolean;
}

function extOf(path: string): string {
  return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
}

function rulesFor(path: string): Rule[] {
  const ext = extOf(path);
  if (ext === "go") {
    return [
      {
        regex: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
        kind: (match) => ((match[0].match(/^\s*func\s+\(/) ? "method" : "function")),
      },
      { regex: /^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/, kind: "type" },
      { regex: /^\s*const\s+([A-Za-z_]\w*)\b/, kind: "constant" },
      { regex: /^\s*var\s+([A-Za-z_]\w*)\b/, kind: "variable" },
    ];
  }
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
  if (ext === "py") {
    return [
      {
        regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
        kind: (match) => (indentOf(match[0]) > 0 ? "method" : "function"),
      },
      { regex: /^\s*class\s+([A-Za-z_]\w*)\b/, kind: "class" },
      { regex: /^([A-Za-z_]\w*)\s*(?::[^=]+)?=/, kind: "variable" },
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
        kind: (match) => (match[0].includes("trait") ? "interface" : "type"),
      },
      {
        regex: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_]\w*)/,
        kind: "constant",
      },
    ];
  }
  if (["java", "kt", "kts", "cs", "swift"].includes(ext)) {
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
        kind: "type",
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

export function extractCodeSymbols(path: string, text: string): CodeSymbol[] {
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

/** A coarse declaration pattern used for cross-file definition search. */
export function declarationPattern(path: string, name: string): string {
  const escaped = escapeRegex(name);
  const ext = extOf(path);
  if (ext === "go") {
    return "^(?:\\s*)func\\s+(?:\\([^)]*\\)\\s*)?" + escaped + "\\b|^\\s*(?:type|var|const)\\s+" + escaped + "\\b";
  }
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].includes(ext)) {
    return "^(?:\\s*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function|class|interface|type|enum|const|let|var)\\s+" + escaped + "\\b";
  }
  if (ext === "py") {
    return "^\\s*(?:async\\s+)?(?:def|class)\\s+" + escaped + "\\b|^" + escaped + "\\s*(?::[^=]+)?=";
  }
  if (ext === "rs") {
    return "^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait|type|const|static)\\s+" + escaped + "\\b";
  }
  return "\\b" + escaped + "\\b";
}

export function isCodeSymbolPath(path: string): boolean {
  const ext = extOf(path);
  return !["md", "markdown", "mdx", "json", "jsonc"].includes(ext);
}
