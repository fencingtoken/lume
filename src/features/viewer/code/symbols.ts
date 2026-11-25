export type CodeSymbolKind =
  | "function"
  | "method"
  | "class"
  | "struct"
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


function extractGoSymbols(text: string): CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  let block: "const" | "var" | "type" | null = null;
  let blockDepth = 0;

  const push = (name: string, kind: CodeSymbolKind, line: string, index: number) => {
    const key = kind + ":" + name + ":" + (index + 1);
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push({
      id: key,
      name,
      kind,
      line: index + 1,
      column: line.indexOf(name) + 1,
      depth: 0,
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || isCommentLine(line)) continue;
    const indented = indentOf(line) > 0;

    if (indented) {
      if (!block) continue;
      if (trimmed.startsWith(")")) {
        block = null;
        blockDepth = 0;
        continue;
      }
      // Struct/interface bodies inside a type (...) block are indented
      // further; their fields and methods are not top-level declarations.
      if (blockDepth > 0) {
        blockDepth += (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length;
        blockDepth = Math.max(0, blockDepth);
        continue;
      }
      if (block === "type") {
        const match = /^([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+(.*)$/.exec(trimmed);
        if (!match) continue;
        const rest = match[2];
        const kind: CodeSymbolKind = rest.startsWith("struct")
          ? "struct"
          : rest.startsWith("interface")
            ? "interface"
            : "type";
        push(match[1], kind, line, index);
        blockDepth = Math.max(
          0,
          (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length,
        );
      } else {
        // var/const members can be typed (mu sync.Mutex), multi-name
        // (a, b int) or iota values (A Kind = iota). Take the leading
        // identifier from each comma-separated declaration.
        for (const raw of trimmed.split("=")[0].split(",")) {
          const name = /^([A-Za-z_]\w*)/.exec(raw.trim())?.[1];
          if (name) push(name, block === "const" ? "constant" : "variable", line, index);
        }
        blockDepth = Math.max(
          0,
          (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length,
        );
      }
      continue;
    }

    if (block && trimmed === ")") {
      block = null;
      blockDepth = 0;
      continue;
    }
    block = null;
    blockDepth = 0;
    if (/^(?:const|var|type)\s*\($/.test(trimmed)) {
      block = /^const/.test(trimmed) ? "const" : /^var/.test(trimmed) ? "var" : "type";
      continue;
    }
    const fn = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(line);
    if (fn) {
      push(fn[1], /^func\s+\(/.test(line) ? "method" : "function", line, index);
      continue;
    }
    const typeDecl = /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+(struct|interface)\b/.exec(line);
    if (typeDecl) {
      push(typeDecl[1], typeDecl[2] === "struct" ? "struct" : "interface", line, index);
      continue;
    }
    const typeAlias = /^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\b/.exec(line);
    if (typeAlias) {
      push(typeAlias[1], "type", line, index);
      continue;
    }
    const decl = /^(const|var)\s+([A-Za-z_]\w*)\b/.exec(line);
    if (decl) {
      push(decl[2], decl[1] === "const" ? "constant" : "variable", line, index);
    }
  }
  return symbols;
}
export function extractCodeSymbols(path: string, text: string): CodeSymbol[] {
  if (extOf(path) === "go") return extractGoSymbols(text);
  const rules = rulesFor(path);
  const symbols: CodeSymbol[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  const isGo = extOf(path) === "go";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || isCommentLine(line)) continue;
    // Go declarations in a function body are indented. Only top-level
    // declarations belong in the outline; locals (e.g. var wg sync.WaitGroup)
    // are not navigable symbols.
    if (isGo && indentOf(line) > 0) continue;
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
export interface GoImportEntry {
  /** Explicit alias, if the source used one. */
  alias?: string;
  path: string;
}


export interface PythonImportTarget {
  module: string;
  level: number;
  /** Original imported name when the code uses an alias. */
  importedName?: string;
}

export interface PythonImports {
  qualifiers: Map<string, PythonImportTarget>;
  symbols: Map<string, PythonImportTarget>;
}

/** Parse Python import/from-import statements into alias tables. */
export function parsePythonImports(text: string): PythonImports {
  const qualifiers = new Map<string, PythonImportTarget>();
  const symbols = new Map<string, PythonImportTarget>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const from = /^from\s+(\.*)([A-Za-z_][\w.]*)?\s+import\s+(.+)$/.exec(line);
    if (from) {
      const level = from[1].length;
      const module = from[2] ?? "";
      for (const part of from[3].split(",")) {
        const match = /^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(part.trim());
        if (!match) continue;
        const importedName = match[1];
        const localName = match[2] ?? importedName;
        if (!module) continue;
        symbols.set(localName, { module, level, importedName });
      }
      continue;
    }
    const plain = /^import\s+(.+)$/.exec(line);
    if (!plain) continue;
    for (const part of plain[1].split(",")) {
      const match = /^([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?$/.exec(part.trim());
      if (!match) continue;
      const module = match[1];
      const localName = match[2] ?? module.split(".")[0];
      qualifiers.set(localName, { module, level: 0 });
    }
  }
  return { qualifiers, symbols };
}
/** Parse Go imports while preserving whether the alias was explicit. */
export function parseGoImportEntries(text: string): GoImportEntry[] {
  const entries: GoImportEntry[] = [];
  const add = (alias: string | undefined, path: string) => {
    if (!path || alias === "_" || alias === "." || path === "_" || path === ".") return;
    if (entries.some((entry) => entry.path === path && entry.alias === alias)) return;
    entries.push({ alias, path });
  };
  for (const match of text.matchAll(/import\s*\(([\s\S]*?)\)/g)) {
    for (const line of match[1].split("\n")) {
      const spec = /^\s*(?:([A-Za-z_]\w*|_|\.)\s+)?"([^"]+)"/.exec(line);
      if (spec) add(spec[1], spec[2]);
    }
  }
  for (const match of text.matchAll(/^\s*import\s+(?:([A-Za-z_]\w*|_|\.)\s+)?"([^"]+)"/gm)) {
    add(match[1], match[2]);
  }
  return entries;
}

/** Alias -> import path, with the package basename as the default alias. */
export function parseGoImports(text: string): Map<string, string> {
  const imports = new Map<string, string>();
  for (const entry of parseGoImportEntries(text)) {
    const name = entry.alias ?? entry.path.split("/").pop() ?? entry.path;
    if (name === "_" || name === ".") continue;
    imports.set(name, entry.path);
  }
  return imports;
}
/** A coarse declaration pattern used for cross-file definition search. */
export function declarationPattern(path: string, name: string): string {
  const escaped = escapeRegex(name);
  const ext = extOf(path);
  if (ext === "go") {
    return "^(?:func\\s+(?:\\([^)]*\\)\\s*)?" + escaped + "\\b|^(?:type|var|const)\\s+" + escaped + "\\b";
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
