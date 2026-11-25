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
  | "field"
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
  /**
   * Muted context shown after the name: a method receiver ("(*Server)"), a
   * type head ("struct", "map[K]V", "= other.T") or a declared type ("string").
   */
  detail?: string;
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


// Shared by the Go and Python outline parsers.

// Long signatures would otherwise turn the hover title into a paragraph.
const DETAIL_MAX = 120;

const UNICODE_IDENT_START = /^[\p{L}_]$/u;
const UNICODE_IDENT_PART = /^[\p{L}\p{Nd}_]$/u;

/** UTF-16 length of the identifier character at `index`, or 0. */
function identCharLength(text: string, index: number, first: boolean): number {
  const code = text.charCodeAt(index);
  if (code < 0x80) {
    if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95) return 1;
    return !first && code >= 48 && code <= 57 ? 1 : 0;
  }
  const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
  return (first ? UNICODE_IDENT_START : UNICODE_IDENT_PART).test(char) ? char.length : 0;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Scanner output as parallel arrays: files can be large and the outline reruns on edits. */
interface TokenArrays {
  count: number;
  kind: Uint8Array;
  start: Uint32Array;
  end: Uint32Array;
}

function newTokenArrays(textLength: number): TokenArrays {
  const capacity = Math.max(256, textLength >> 2);
  return {
    count: 0,
    kind: new Uint8Array(capacity),
    start: new Uint32Array(capacity),
    end: new Uint32Array(capacity),
  };
}

function pushToken(tokens: TokenArrays, kind: number, from: number, to: number): void {
  if (tokens.count === tokens.kind.length) {
    const capacity = tokens.kind.length * 2;
    const kinds = new Uint8Array(capacity);
    const starts = new Uint32Array(capacity);
    const ends = new Uint32Array(capacity);
    kinds.set(tokens.kind);
    starts.set(tokens.start);
    ends.set(tokens.end);
    tokens.kind = kinds;
    tokens.start = starts;
    tokens.end = ends;
  }
  tokens.kind[tokens.count] = kind;
  tokens.start[tokens.count] = from;
  tokens.end[tokens.count] = to;
  tokens.count += 1;
}

interface TokenSpans {
  start: ArrayLike<number>;
  end: ArrayLike<number>;
}

/**
 * Tokens [from, to) as one line of code. Source spacing is kept, except that
 * a list split over lines prints as it would on one line: no space inside
 * brackets or before commas, and no trailing comma. `piece` returns a token's
 * text and the last token it covers, or "" to drop the token.
 */
function joinTokens(
  spans: TokenSpans,
  from: number,
  to: number,
  piece: (index: number) => [string, number],
): string {
  let out = "";
  let previous = -1;
  let previousText = "";
  for (let index = from; index < to; index += 1) {
    const [text, last] = piece(index);
    if (!text) continue;
    const closes = text === ")" || text === "]";
    if (previous >= 0 && spans.start[index] > spans.end[previous]) {
      const opens = previousText === "(" || previousText === "[";
      if (!opens && !closes && text !== ",") out += " ";
    }
    if (closes && out.endsWith(",")) out = out.slice(0, -1);
    out += text;
    previous = last;
    previousText = text;
    index = last;
  }
  return capDetail(out);
}

function capDetail(text: string): string {
  return text.length > DETAIL_MAX ? text.slice(0, DETAIL_MAX - 1) + "…" : text;
}

/** Builds symbols from name offsets with 1-based positions and unique ids. */
function symbolCollector(text: string) {
  const symbols: CodeSymbol[] = [];
  const ids = new Set<string>();
  const lineStarts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lineStarts.push(at + 1);
  const add = (name: string, offset: number, kind: CodeSymbolKind, depth: number, detail?: string) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    const line = low + 1;
    const column = offset - lineStarts[low] + 1;
    let id = kind + ":" + name + ":" + line;
    if (ids.has(id)) id += ":" + column;
    ids.add(id);
    const symbol: CodeSymbol = { id, name, kind, line, column, depth };
    if (detail) symbol.detail = detail;
    symbols.push(symbol);
  };
  return { symbols, add };
}

// Go outline
//
// A small declaration parser over a Go token stream, close to what gopls
// reports as document symbols. The scanner consumes comments and string
// literals, so braces, parentheses or keywords inside them never affect
// structure, and it inserts semicolons at line ends the way the Go scanner
// does, which delimits specs and struct fields without guessing from
// indentation. Function bodies and initializer expressions are skipped as
// balanced bracket groups, so locals and func-literal internals never reach
// the outline.

const GO_IDENT = 1;
const GO_KEYWORD = 2;
const GO_LITERAL = 3;
const GO_STRING = 4;
const GO_OP = 5;
const GO_SEMI = 6;

const GO_KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else",
  "fallthrough", "for", "func", "go", "goto", "if", "import", "interface",
  "map", "package", "range", "return", "select", "struct", "switch", "type", "var",
]);

// Keywords after which a line break still ends the statement.
const GO_SEMI_KEYWORDS = new Set(["break", "continue", "fallthrough", "return"]);

// gofmt never starts a line inside a body or group with one of these, so one
// at column 1 means the previous declaration was left unbalanced (typically
// mid-edit) and parsing restarts there instead of losing the rest of the file.
const GO_TOP_LEVEL_KEYWORDS = new Set(["func", "type", "var", "const", "import"]);

const GO_OPERATORS_3 = new Set(["<<=", ">>=", "&^=", "..."]);
const GO_OPERATORS_2 = new Set([
  "&&", "||", "<-", "++", "--", "==", "!=", "<=", ">=", ":=", "+=", "-=",
  "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "&^",
]);

interface GoTokens extends TokenArrays {
  text: string;
}

function tokenizeGo(text: string): GoTokens {
  const tokens: GoTokens = { text, ...newTokenArrays(text.length) };
  const push = (tokenKind: number, from: number, to: number) => pushToken(tokens, tokenKind, from, to);
  // Go inserts a semicolon at a line break after an identifier, a literal,
  // break/continue/fallthrough/return, ++, --, ), ] or }.
  let semicolonDue = false;
  const length = text.length;
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code === 10) {
      if (semicolonDue) push(GO_SEMI, index, index);
      semicolonDue = false;
      index += 1;
      continue;
    }
    if (code === 32 || code === 9 || code === 13 || code === 0xfeff) {
      index += 1;
      continue;
    }
    if (code === 47 && text.charCodeAt(index + 1) === 47) {
      const lineEnd = text.indexOf("\n", index);
      index = lineEnd < 0 ? length : lineEnd;
      continue;
    }
    if (code === 47 && text.charCodeAt(index + 1) === 42) {
      const close = text.indexOf("*/", index + 2);
      const stop = close < 0 ? length : close + 2;
      // A general comment spanning lines acts like a line break.
      const lineBreak = text.indexOf("\n", index);
      if (semicolonDue && lineBreak >= 0 && lineBreak < stop) {
        push(GO_SEMI, index, index);
        semicolonDue = false;
      }
      index = stop;
      continue;
    }
    if (code === 34 || code === 39) {
      // An unterminated string or rune ends at the line end, as in the Go
      // scanner, so a quote typed mid-edit does not swallow the file.
      let cursor = index + 1;
      while (cursor < length) {
        const char = text.charCodeAt(cursor);
        if (char === code) {
          cursor += 1;
          break;
        }
        if (char === 10) break;
        cursor += char === 92 && text.charCodeAt(cursor + 1) !== 10 ? 2 : 1;
      }
      cursor = Math.min(cursor, length);
      push(code === 34 ? GO_STRING : GO_LITERAL, index, cursor);
      semicolonDue = true;
      index = cursor;
      continue;
    }
    if (code === 96) {
      const close = text.indexOf("`", index + 1);
      const stop = close < 0 ? length : close + 1;
      push(GO_STRING, index, stop);
      semicolonDue = true;
      index = stop;
      continue;
    }
    if (isAsciiDigit(code) || (code === 46 && isAsciiDigit(text.charCodeAt(index + 1)))) {
      let cursor = index + 1;
      while (cursor < length) {
        const char = text.charCodeAt(cursor);
        const previous = text.charCodeAt(cursor - 1) | 32;
        // Exponent signs (1e+9, 0x1p-2) belong to the literal.
        if ((char === 43 || char === 45) && (previous === 101 || previous === 112)) cursor += 1;
        else if (char === 46 || char === 95 || identCharLength(text, cursor, false) === 1) cursor += 1;
        else break;
      }
      push(GO_LITERAL, index, cursor);
      semicolonDue = true;
      index = cursor;
      continue;
    }
    const identLength = identCharLength(text, index, true);
    if (identLength > 0) {
      let cursor = index + identLength;
      for (let part = identCharLength(text, cursor, false); part > 0; part = identCharLength(text, cursor, false)) {
        cursor += part;
      }
      const word = text.slice(index, cursor);
      const keyword = GO_KEYWORDS.has(word);
      push(keyword ? GO_KEYWORD : GO_IDENT, index, cursor);
      semicolonDue = !keyword || GO_SEMI_KEYWORDS.has(word);
      index = cursor;
      continue;
    }
    if (code === 59) {
      push(GO_SEMI, index, index + 1);
      semicolonDue = false;
      index += 1;
      continue;
    }
    const width = GO_OPERATORS_3.has(text.slice(index, index + 3))
      ? 3
      : GO_OPERATORS_2.has(text.slice(index, index + 2))
        ? 2
        : 1;
    push(GO_OP, index, index + width);
    semicolonDue =
      width === 1
        ? code === 41 || code === 93 || code === 125
        : width === 2 && (text.startsWith("++", index) || text.startsWith("--", index));
    index += width;
  }
  if (semicolonDue) push(GO_SEMI, length, length);
  return tokens;
}

function goText(t: GoTokens, index: number): string {
  return t.text.slice(t.start[index], t.end[index]);
}

function goIsOp(t: GoTokens, index: number, op: string): boolean {
  return (
    index < t.count &&
    t.kind[index] === GO_OP &&
    t.end[index] - t.start[index] === op.length &&
    t.text.startsWith(op, t.start[index])
  );
}

function goIsKeyword(t: GoTokens, index: number, keyword: string): boolean {
  return index < t.count && t.kind[index] === GO_KEYWORD && goText(t, index) === keyword;
}

/** 1 for an opening bracket, -1 for a closing one, 0 otherwise. */
function goBracket(t: GoTokens, index: number): number {
  if (index >= t.count || t.kind[index] !== GO_OP || t.end[index] - t.start[index] !== 1) return 0;
  const code = t.text.charCodeAt(t.start[index]);
  if (code === 40 || code === 91 || code === 123) return 1;
  return code === 41 || code === 93 || code === 125 ? -1 : 0;
}

function goIsResyncPoint(t: GoTokens, index: number): boolean {
  if (index >= t.count || t.kind[index] !== GO_KEYWORD) return false;
  const offset = t.start[index];
  return (
    (offset === 0 || t.text.charCodeAt(offset - 1) === 10) &&
    GO_TOP_LEVEL_KEYWORDS.has(goText(t, index))
  );
}

/** Index after the bracket group opened at `open`, or where an unterminated one gives up. */
function goSkipGroup(t: GoTokens, open: number): number {
  let depth = 0;
  for (let index = open; index < t.count; index += 1) {
    if (index > open && goIsResyncPoint(t, index)) return index;
    const bracket = goBracket(t, index);
    if (bracket > 0) depth += 1;
    else if (bracket < 0) {
      depth -= 1;
      if (depth <= 0) return index + 1;
    }
  }
  return t.count;
}

/**
 * Index of the token ending the construct that starts at `from`: a semicolon,
 * or a closing bracket of the enclosing group (or "=" with `stopAtAssign`),
 * at nesting level 0. Nested groups such as func bodies are skipped whole.
 */
function goSkipTo(t: GoTokens, from: number, stopAtAssign = false): number {
  let depth = 0;
  for (let index = from; index < t.count; index += 1) {
    const kind = t.kind[index];
    if (kind === GO_SEMI) {
      if (depth === 0) return index;
    } else if (kind === GO_OP) {
      const bracket = goBracket(t, index);
      if (bracket > 0) depth += 1;
      else if (bracket < 0) {
        if (depth === 0) return index;
        depth -= 1;
      } else if (stopAtAssign && depth === 0 && goIsOp(t, index, "=")) return index;
    } else if (index > from && goIsResyncPoint(t, index)) return index;
  }
  return t.count;
}

function goGroupIsEmpty(t: GoTokens, from: number, to: number): boolean {
  for (let index = from; index < to; index += 1) {
    if (t.kind[index] !== GO_SEMI) return false;
  }
  return true;
}

/**
 * Type expression text on one line, spaced like gofmt. Nested struct and
 * interface bodies collapse to {…} so a field type stays short.
 */
function goTypeText(t: GoTokens, from: number, to: number): string {
  return joinTokens(t, from, to, (index) => {
    if (t.kind[index] === GO_SEMI) return ["", index];
    const text = goText(t, index);
    if (t.kind[index] === GO_KEYWORD && (text === "struct" || text === "interface") && goIsOp(t, index + 1, "{")) {
      const after = Math.min(goSkipGroup(t, index + 1), to);
      const body = goGroupIsEmpty(t, index + 2, after - 1) ? "{}" : "{…}";
      return [text + body, Math.max(index, after - 1)];
    }
    return [text, index];
  });
}

interface GoTypeHead {
  kind: CodeSymbolKind;
  detail: string;
  /** Index of "{" when the type is a struct or interface literal with members. */
  body?: number;
}

/** Kind and detail of the type expression in [from, to). */
function goTypeHead(t: GoTokens, from: number, to: number): GoTypeHead {
  const keyword = from < to && t.kind[from] === GO_KEYWORD ? goText(t, from) : "";
  if ((keyword === "struct" || keyword === "interface") && goIsOp(t, from + 1, "{")) {
    const after = goSkipGroup(t, from + 1);
    if (after >= to) {
      const empty = goGroupIsEmpty(t, from + 2, after - 1);
      return {
        kind: keyword,
        detail: empty ? keyword + "{}" : keyword,
        body: empty ? undefined : from + 1,
      };
    }
  }
  return { kind: "type", detail: goTypeText(t, from, to) };
}

/**
 * Whether the "[" after a type name opens type parameters rather than an
 * array length. Mirrors the go/parser decision: [N] and [N+1] are arrays,
 * while [T any], [S ~[]E] and [K, V any] are parameter lists.
 */
function goIsTypeParams(t: GoTokens, open: number): boolean {
  const close = goSkipGroup(t, open) - 1;
  const first = open + 1;
  const second = open + 2;
  if (second >= close || t.kind[first] !== GO_IDENT) return false;
  if (t.kind[second] === GO_IDENT || t.kind[second] === GO_KEYWORD) return true;
  if (goIsOp(t, second, "~") || goIsOp(t, second, "[") || goIsOp(t, second, ",")) return true;
  if (!goIsOp(t, second, "*") && !goIsOp(t, second, "(")) return false;
  // [P *C] and [P (C)] are array lengths unless a type literal follows, or a
  // comma or ~ shows a parameter list.
  if (goIsOp(t, second + 1, "[") || t.kind[second + 1] === GO_KEYWORD) return true;
  for (let index = second; index < close; index += 1) {
    if (goBracket(t, index) > 0) index = goSkipGroup(t, index) - 1;
    else if (goIsOp(t, index, ",") || goIsOp(t, index, "~")) return true;
  }
  return false;
}

/** Name token of an embedded field or element ([*]T, pkg.T, T[args]), or -1. */
function goEmbeddedName(t: GoTokens, from: number, to: number): number {
  let index = goIsOp(t, from, "*") ? from + 1 : from;
  if (index >= to || t.kind[index] !== GO_IDENT) return -1;
  let name = index;
  index += 1;
  if (goIsOp(t, index, ".") && index + 1 < to && t.kind[index + 1] === GO_IDENT) {
    name = index + 1;
    index += 2;
  }
  if (goIsOp(t, index, "[")) index = goSkipGroup(t, index);
  return index === to ? name : -1;
}

/** "(*Server)" for receivers such as (s *Server) or (l *List[T]). */
function goReceiverDetail(t: GoTokens, from: number, to: number): string | undefined {
  let pointer = false;
  let name = -1;
  for (let index = from; index < to; index += 1) {
    if (goIsOp(t, index, "[")) index = goSkipGroup(t, index) - 1;
    else if (goIsOp(t, index, "*")) pointer = true;
    else if (t.kind[index] === GO_IDENT) name = index;
  }
  return name < 0 ? undefined : "(" + (pointer ? "*" : "") + goText(t, name) + ")";
}

function extractGoSymbols(text: string): CodeSymbol[] {
  const t = tokenizeGo(text);
  const { symbols, add } = symbolCollector(text);
  const emit = (nameIndex: number, kind: CodeSymbolKind, depth: number, detail?: string) =>
    add(goText(t, nameIndex), t.start[nameIndex], kind, depth, detail);

  // Children of the struct or interface literal whose "{" is at `open`.
  const members = (open: number, isInterface: boolean, depth: number) => {
    let index = open + 1;
    while (index < t.count) {
      if (t.kind[index] === GO_SEMI) {
        index += 1;
        continue;
      }
      if (goBracket(t, index) < 0 || goIsResyncPoint(t, index)) return;
      const stop = goSkipTo(t, index);
      if (isInterface) interfaceElement(index, stop, depth);
      else structField(index, stop, depth);
      index = Math.max(stop, index + 1);
    }
  };

  const structField = (from: number, to: number, depth: number) => {
    // The trailing string literal is the field tag, not part of the type.
    const stop = to > from && t.kind[to - 1] === GO_STRING ? to - 1 : to;
    if (stop <= from) return;
    const embedded = goEmbeddedName(t, from, stop);
    if (embedded >= 0) {
      // Like gopls, an embedded field is named by its type name.
      emit(embedded, "field", depth, goTypeText(t, from, stop));
      return;
    }
    const names: number[] = [];
    let index = from;
    while (index < stop && t.kind[index] === GO_IDENT) {
      names.push(index);
      index += 1;
      if (!goIsOp(t, index, ",")) break;
      index += 1;
    }
    if (names.length === 0 || index >= stop) return;
    const head = goTypeHead(t, index, stop);
    for (const name of names) emit(name, "field", depth, head.detail);
    if (head.body !== undefined && names.length === 1) {
      members(head.body, head.kind === "interface", depth + 1);
    }
  };

  const interfaceElement = (from: number, to: number, depth: number) => {
    if (t.kind[from] === GO_IDENT && goIsOp(t, from + 1, "(")) {
      emit(from, "method", depth);
      return;
    }
    // Embedded interfaces are fields as in gopls; unions such as
    // ~int | ~string name no symbol and are left out.
    const embedded = goEmbeddedName(t, from, to);
    if (embedded >= 0) emit(embedded, "field", depth, goTypeText(t, from, to));
  };

  const funcDecl = (at: number): number => {
    let index = at + 1;
    let receiver: string | undefined;
    const isMethod = goIsOp(t, index, "(");
    if (isMethod) {
      const after = goSkipGroup(t, index);
      receiver = goReceiverDetail(t, index + 1, after - 1);
      index = after;
    }
    if (index >= t.count || t.kind[index] !== GO_IDENT) return index;
    emit(index, isMethod ? "method" : "function", 0, receiver);
    index += 1;
    if (goIsOp(t, index, "[")) index = goSkipGroup(t, index);
    if (goIsOp(t, index, "(")) index = goSkipGroup(t, index);
    // Results run up to the body; braces of struct{} and interface{} in a
    // result type are part of the type.
    while (index < t.count && t.kind[index] !== GO_SEMI && !goIsResyncPoint(t, index)) {
      if (goIsOp(t, index, "{")) return goSkipGroup(t, index);
      if ((goIsKeyword(t, index, "struct") || goIsKeyword(t, index, "interface")) && goIsOp(t, index + 1, "{")) {
        index = goSkipGroup(t, index + 1);
        continue;
      }
      const bracket = goBracket(t, index);
      if (bracket < 0) return index;
      index = bracket > 0 ? goSkipGroup(t, index) : index + 1;
    }
    return index;
  };

  const typeSpec = (from: number): number => {
    if (t.kind[from] !== GO_IDENT) return goSkipTo(t, from);
    let index = from + 1;
    if (goIsOp(t, index, "[") && goIsTypeParams(t, index)) index = goSkipGroup(t, index);
    const alias = goIsOp(t, index, "=");
    if (alias) index += 1;
    const stop = goSkipTo(t, index);
    const head = goTypeHead(t, index, stop);
    emit(from, head.kind, 0, head.detail ? (alias ? "= " : "") + head.detail : undefined);
    if (head.body !== undefined) members(head.body, head.kind === "interface", 1);
    return stop;
  };

  // In a const group, a spec without values repeats the previous expression
  // list and its type (iota enums), so it inherits the previous type detail.
  const valueSpec = (from: number, isConst: boolean, repeated: string | undefined) => {
    const names: number[] = [];
    let index = from;
    while (index < t.count && t.kind[index] === GO_IDENT) {
      names.push(index);
      index += 1;
      if (!goIsOp(t, index, ",")) break;
      index += 1;
    }
    if (names.length === 0) return { next: goSkipTo(t, from), type: undefined, hasValue: false };
    const typeEnd = goSkipTo(t, index, true);
    const head = typeEnd > index ? goTypeHead(t, index, typeEnd) : undefined;
    const type = head?.detail || undefined;
    const hasValue = goIsOp(t, typeEnd, "=");
    const next = hasValue ? goSkipTo(t, typeEnd + 1) : typeEnd;
    const detail = isConst && !hasValue && !type ? repeated : type;
    for (const name of names) emit(name, isConst ? "constant" : "variable", 0, detail);
    if (head?.body !== undefined && names.length === 1) {
      members(head.body, head.kind === "interface", 1);
    }
    return { next, type, hasValue };
  };

  // Specs of a parenthesized declaration group starting after its "(".
  const group = (from: number, spec: (index: number) => number): number => {
    let index = from;
    while (index < t.count) {
      if (t.kind[index] === GO_SEMI) {
        index += 1;
        continue;
      }
      if (goIsOp(t, index, ")")) return index + 1;
      if (goBracket(t, index) < 0 || goIsResyncPoint(t, index)) return index;
      index = Math.max(spec(index), index + 1);
    }
    return index;
  };

  const typeDecl = (at: number): number =>
    goIsOp(t, at + 1, "(") ? group(at + 2, typeSpec) : typeSpec(at + 1);

  const valueDecl = (at: number): number => {
    const isConst = goIsKeyword(t, at, "const");
    let repeated: string | undefined;
    const spec = (from: number): number => {
      const result = valueSpec(from, isConst, repeated);
      if (result.hasValue) repeated = result.type;
      return result.next;
    };
    return goIsOp(t, at + 1, "(") ? group(at + 2, spec) : spec(at + 1);
  };

  let index = 0;
  while (index < t.count) {
    if (t.kind[index] === GO_SEMI) {
      index += 1;
      continue;
    }
    let next = index;
    if (t.kind[index] === GO_KEYWORD) {
      const keyword = goText(t, index);
      if (keyword === "func") next = funcDecl(index);
      else if (keyword === "type") next = typeDecl(index);
      else if (keyword === "var" || keyword === "const") next = valueDecl(index);
    }
    // package and import clauses, or stray tokens: skip the statement.
    if (next === index) next = goSkipTo(t, index + 1);
    index = Math.max(next, index + 1);
  }
  return symbols;
}

// Python outline
//
// Python structure is lines and indentation, so the scanner produces logical
// lines (physical lines joined inside brackets or after a backslash) with
// their indentation. Comments and every string form, including triple-quoted
// docstrings and f-strings with nested quotes, are consumed whole, so code
// inside them never becomes a symbol. A block stack then separates module,
// class and function scope; everything in a function body is a local.

const PY_NAME = 1;
const PY_NUMBER = 2;
const PY_STRING = 3;
const PY_OP = 4;

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally", "for",
  "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not",
  "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

// Blocks that do not open a scope: names bound in an if, try or for body at
// module level are still module names.
const PY_BLOCK_KEYWORDS = new Set([
  "if", "elif", "else", "for", "while", "try", "except", "finally", "with",
]);

const PY_STRING_PREFIXES = new Set(["r", "u", "b", "br", "rb", "f", "fr", "rf", "t", "tr", "rt", "ur"]);

const PY_OPERATORS_3 = new Set(["**=", "//=", ">>=", "<<=", "..."]);
const PY_OPERATORS_2 = new Set([
  "**", "//", "<<", ">>", "<=", ">=", "==", "!=", "<>", "->", ":=",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "@=",
]);

// def and class cannot appear inside brackets, so one starting a line there
// means a bracket was left open (typically mid-edit) and the line is a new
// statement after all.
const PY_RESYNC = /(?:async[ \t]+)?(?:def|class)[ \t]/y;

interface PyLine {
  from: number;
  to: number;
  indent: number;
}

interface PyTokens extends TokenArrays {
  text: string;
  /** Logical lines as token ranges with their indentation width. */
  lines: PyLine[];
}

/** Index of the quote that opens a string, if `index` starts a string prefix. */
function pyPrefixedQuote(text: string, index: number, wordEnd: number): number {
  const quote = text.charCodeAt(wordEnd);
  if (quote !== 34 && quote !== 39) return -1;
  return PY_STRING_PREFIXES.has(text.slice(index, wordEnd).toLowerCase()) ? wordEnd : -1;
}

/**
 * End of the string literal whose opening quote is at `quote`. Replacement
 * fields of f-strings are scanned as code, so nested quotes (PEP 701) and
 * format specs do not end the literal early.
 */
function pyStringEnd(text: string, quote: number, raw: boolean, formatted: boolean): number {
  const mark = text.charCodeAt(quote);
  const triple = text.charCodeAt(quote + 1) === mark && text.charCodeAt(quote + 2) === mark;
  const length = text.length;
  let index = quote + (triple ? 3 : 1);
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code === mark && (!triple || (text.charCodeAt(index + 1) === mark && text.charCodeAt(index + 2) === mark))) {
      return index + (triple ? 3 : 1);
    }
    // An unterminated one-line string ends at the line end, so a quote typed
    // mid-edit does not swallow the rest of the file.
    if (code === 10 && !triple) return index;
    if (code === 92) {
      // \N{NAME} escapes contain braces that are not replacement fields.
      if (formatted && !raw && text.charCodeAt(index + 1) === 78 && text.charCodeAt(index + 2) === 123) {
        const close = text.indexOf("}", index + 3);
        index = close < 0 ? length : close + 1;
      } else index += 2;
      continue;
    }
    if (formatted && code === 123) {
      index = text.charCodeAt(index + 1) === 123 ? index + 2 : pyFieldEnd(text, index + 1, mark, triple);
      continue;
    }
    index += 1;
  }
  return length;
}

/** Index after the "}" closing the f-string replacement field that starts at `index`. */
function pyFieldEnd(text: string, index: number, mark: number, triple: boolean): number {
  const length = text.length;
  let depth = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code === 10 && !triple) return index;
    if (code === 34 || code === 39) {
      index = pyStringEnd(text, index, false, false);
      continue;
    }
    const word = identCharLength(text, index, true);
    if (word > 0) {
      let wordEnd = index + word;
      while (identCharLength(text, wordEnd, false) > 0) wordEnd += identCharLength(text, wordEnd, false);
      const quote = pyPrefixedQuote(text, index, wordEnd);
      if (quote < 0) index = wordEnd;
      else {
        const prefix = text.slice(index, quote).toLowerCase();
        index = pyStringEnd(text, quote, prefix.includes("r"), /[ft]/.test(prefix));
      }
      continue;
    }
    if (code === 40 || code === 91 || code === 123) depth += 1;
    else if (code === 41 || code === 93) depth -= 1;
    else if (code === 125) {
      if (depth <= 0) return index + 1;
      depth -= 1;
    } else if (code === 58 && depth <= 0) {
      // The format spec is literal text that may hold nested fields.
      index += 1;
      while (index < length) {
        const char = text.charCodeAt(index);
        if (char === 125) return index + 1;
        if ((char === 10 && !triple) || char === mark) return index;
        index = char === 123 ? pyFieldEnd(text, index + 1, mark, triple) : index + 1;
      }
      return length;
    }
    index += 1;
  }
  return length;
}

function tokenizePython(text: string): PyTokens {
  const tokens: PyTokens = { text, lines: [], ...newTokenArrays(text.length) };
  const length = text.length;
  let depth = 0;
  let lineFrom = -1;
  let indent = 0;
  let lineStart = true;
  const closeLine = () => {
    if (lineFrom >= 0 && tokens.count > lineFrom) tokens.lines.push({ from: lineFrom, to: tokens.count, indent });
    lineFrom = -1;
  };
  const push = (kind: number, from: number, to: number) => {
    if (lineFrom < 0) lineFrom = tokens.count;
    pushToken(tokens, kind, from, to);
  };
  let index = 0;
  while (index < length) {
    if (lineStart) {
      lineStart = false;
      let width = 0;
      for (; index < length; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 32) width += 1;
        else if (code === 9) width += 8 - (width % 8);
        else if (code !== 12) break;
      }
      PY_RESYNC.lastIndex = index;
      if (depth > 0 && PY_RESYNC.test(text)) {
        closeLine();
        depth = 0;
      }
      if (depth === 0) indent = width;
      continue;
    }
    const code = text.charCodeAt(index);
    if (code === 10) {
      if (depth === 0) closeLine();
      lineStart = true;
      index += 1;
      continue;
    }
    if (code === 32 || code === 9 || code === 13 || code === 12 || code === 0xfeff) {
      index += 1;
      continue;
    }
    if (code === 35) {
      const lineEnd = text.indexOf("\n", index);
      index = lineEnd < 0 ? length : lineEnd;
      continue;
    }
    if (code === 92) {
      // A backslash before the line end joins the next physical line.
      const next = text.charCodeAt(index + 1) === 13 ? index + 2 : index + 1;
      if (text.charCodeAt(next) === 10 || next >= length) {
        index = next + 1;
        continue;
      }
    }
    if (code === 34 || code === 39) {
      const stop = pyStringEnd(text, index, false, false);
      push(PY_STRING, index, stop);
      index = stop;
      continue;
    }
    const word = identCharLength(text, index, true);
    if (word > 0) {
      let wordEnd = index + word;
      for (let part = identCharLength(text, wordEnd, false); part > 0; part = identCharLength(text, wordEnd, false)) {
        wordEnd += part;
      }
      const quote = pyPrefixedQuote(text, index, wordEnd);
      if (quote >= 0) {
        const prefix = text.slice(index, quote).toLowerCase();
        const stop = pyStringEnd(text, quote, prefix.includes("r"), /[ft]/.test(prefix));
        push(PY_STRING, index, stop);
        index = stop;
      } else {
        push(PY_NAME, index, wordEnd);
        index = wordEnd;
      }
      continue;
    }
    if (isAsciiDigit(code) || (code === 46 && isAsciiDigit(text.charCodeAt(index + 1)))) {
      let cursor = index + 1;
      while (cursor < length) {
        const char = text.charCodeAt(cursor);
        if ((char === 43 || char === 45) && (text.charCodeAt(cursor - 1) | 32) === 101) cursor += 1;
        else if (char === 46 || char === 95 || identCharLength(text, cursor, false) === 1) cursor += 1;
        else break;
      }
      push(PY_NUMBER, index, cursor);
      index = cursor;
      continue;
    }
    const width = PY_OPERATORS_3.has(text.slice(index, index + 3))
      ? 3
      : PY_OPERATORS_2.has(text.slice(index, index + 2))
        ? 2
        : 1;
    if (width === 1 && (code === 40 || code === 91 || code === 123)) depth += 1;
    else if (width === 1 && (code === 41 || code === 93 || code === 125)) depth = Math.max(0, depth - 1);
    push(PY_OP, index, index + width);
    index += width;
  }
  closeLine();
  return tokens;
}

function pyText(t: PyTokens, index: number): string {
  return t.text.slice(t.start[index], t.end[index]);
}

function pyIsOp(t: PyTokens, index: number, op: string): boolean {
  return (
    index < t.count &&
    t.kind[index] === PY_OP &&
    t.end[index] - t.start[index] === op.length &&
    t.text.startsWith(op, t.start[index])
  );
}

/** An identifier that can be bound (soft keywords such as match or type included). */
function pyIsPlainName(t: PyTokens, index: number): boolean {
  return index < t.count && t.kind[index] === PY_NAME && !PY_KEYWORDS.has(pyText(t, index));
}

function pyBracket(t: PyTokens, index: number): number {
  if (index >= t.count || t.kind[index] !== PY_OP || t.end[index] - t.start[index] !== 1) return 0;
  const code = t.text.charCodeAt(t.start[index]);
  if (code === 40 || code === 91 || code === 123) return 1;
  return code === 41 || code === 93 || code === 125 ? -1 : 0;
}

/** Index after the bracket group opened at `open`, bounded by `to`. */
function pySkipGroup(t: PyTokens, open: number, to: number): number {
  let depth = 0;
  for (let index = open; index < to; index += 1) {
    depth += pyBracket(t, index);
    if (depth <= 0) return index + 1;
  }
  return to;
}

/** Positions of `op` at bracket depth 0 in [from, to). */
function pyFindAll(t: PyTokens, from: number, to: number, op: string, first = false): number[] {
  const found: number[] = [];
  let depth = 0;
  for (let index = from; index < to; index += 1) {
    const bracket = pyBracket(t, index);
    if (bracket !== 0) depth = Math.max(0, depth + bracket);
    else if (depth === 0 && pyIsOp(t, index, op)) {
      found.push(index);
      if (first) break;
    }
  }
  return found;
}

function pyFind(t: PyTokens, from: number, to: number, op: string): number {
  return pyFindAll(t, from, to, op, true)[0] ?? -1;
}

/** [from, to) split at depth-0 occurrences of `op`. */
function pySplit(t: PyTokens, from: number, to: number, op: string): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let start = from;
  for (const at of pyFindAll(t, from, to, op)) {
    parts.push([start, at]);
    start = at + 1;
  }
  parts.push([start, to]);
  return parts;
}

function pyHasName(t: PyTokens, from: number, to: number, name: string): boolean {
  for (let index = from; index < to; index += 1) {
    if (t.kind[index] === PY_NAME && pyText(t, index) === name) return true;
  }
  return false;
}

function pyCompact(t: PyTokens, from: number, to: number): string {
  return joinTokens(t, from, to, (index) => [pyText(t, index), index]);
}

/** "= value" for an alias, without the parentheses that only allow line breaks. */
function pyAliasDetail(t: PyTokens, from: number, to: number): string {
  const wrapped =
    pyIsOp(t, from, "(") && pySkipGroup(t, from, to) === to && pyFind(t, from + 1, to - 1, ",") < 0;
  return "= " + (wrapped ? pyCompact(t, from + 1, to - 1) : pyCompact(t, from, to));
}

/** Names bound by an assignment target list: a, b = …, (x, *rest) = … */
function pyTargets(t: PyTokens, from: number, to: number, out: number[]): void {
  for (const [start, stop] of pySplit(t, from, to, ",")) {
    const index = pyIsOp(t, start, "*") ? start + 1 : start;
    if (index + 1 === stop && pyIsPlainName(t, index)) out.push(index);
    else if ((pyIsOp(t, index, "(") || pyIsOp(t, index, "[")) && pySkipGroup(t, index, stop) === stop) {
      pyTargets(t, index + 1, stop - 1, out);
    }
  }
}

const PY_TYPE_FACTORIES = new Set(["TypeVar", "ParamSpec", "TypeVarTuple", "NewType"]);

/** Kind of a module-level name: T = TypeVar("T") declares a type, MAX_SIZE is a constant. */
function pyModuleKind(t: PyTokens, name: number, valueFrom: number, to: number): CodeSymbolKind {
  if (valueFrom >= 0) {
    let index = valueFrom;
    while (t.kind[index] === PY_NAME && pyIsOp(t, index + 1, ".") && index + 2 < to) index += 2;
    if (t.kind[index] === PY_NAME && PY_TYPE_FACTORIES.has(pyText(t, index)) && pyIsOp(t, index + 1, "(")) {
      return "type";
    }
  }
  return /^_*[A-Z][A-Z0-9_]*$/.test(pyText(t, name)) ? "constant" : "variable";
}

// Decorators that change how a function is called or accessed; other
// decorators (routes, caches, fixtures) would only add noise to the outline.
const PY_MARKER_DECORATORS = new Set([
  "property", "cached_property", "staticmethod", "classmethod", "abstractmethod", "overload",
]);
const PY_ACCESSOR_DECORATORS = new Set(["setter", "getter", "deleter"]);

interface PyBlock {
  indent: number;
  kind: "class" | "def" | "block";
  /** Depth of the symbols declared directly in this scope. */
  depth: number;
}

function extractPythonSymbols(text: string): CodeSymbol[] {
  const t = tokenizePython(text);
  const { symbols, add } = symbolCollector(text);
  const emit = (index: number, kind: CodeSymbolKind, depth: number, detail?: string) =>
    add(pyText(t, index), t.start[index], kind, depth, detail);
  const stack: PyBlock[] = [];
  let decorators: Array<[number, number]> = [];

  const markers = (): string[] => {
    const out: string[] = [];
    for (const [from, to] of decorators) {
      // Plain dotted names only; a call such as @lru_cache(maxsize=1) is skipped.
      let dotted = (to - from) % 2 === 1;
      for (let index = from; dotted && index < to; index += 1) {
        dotted = (index - from) % 2 === 0 ? t.kind[index] === PY_NAME : pyIsOp(t, index, ".");
      }
      if (!dotted) continue;
      const last = pyText(t, to - 1);
      if (PY_ACCESSOR_DECORATORS.has(last) && to - from === 3) out.push("@" + pyText(t, from) + "." + last);
      else if (PY_MARKER_DECORATORS.has(last)) out.push("@" + last);
    }
    return out;
  };

  // "(path, *args, **kwargs) -> str": parameter names only, without the
  // implied self or cls of a method.
  const signature = (open: number, close: number, returns: string, isMethod: boolean): string => {
    const parts = markers();
    const accessor = parts.some((part) => part === "@property" || part === "@cached_property" || part.includes("."));
    const params: string[] = [];
    if (open >= 0) {
      for (const [from, to] of pySplit(t, open + 1, close, ",")) {
        const starred = pyIsOp(t, from, "*") || pyIsOp(t, from, "**");
        const name = starred ? from + 1 : from;
        if (name < to && t.kind[name] === PY_NAME) params.push((starred ? pyText(t, from) : "") + pyText(t, name));
      }
    }
    if (isMethod && !parts.includes("@staticmethod") && params.length > 0 && !params[0].startsWith("*")) {
      params.shift();
    }
    if (!accessor) parts.push("(" + params.join(", ") + ")");
    if (returns) parts.push("-> " + returns);
    return capDetail(parts.join(" "));
  };

  const defStatement = (head: number, to: number, indent: number, scope: PyBlock | undefined) => {
    const name = head + 1;
    const depth = scope ? scope.depth : 0;
    // Even a header still being typed opens a body that must stay hidden.
    stack.push({ indent, kind: "def", depth: depth + 1 });
    if (name >= to || !pyIsPlainName(t, name)) return;
    let index = name + 1;
    if (pyIsOp(t, index, "[")) index = pySkipGroup(t, index, to);
    let open = -1;
    let close = -1;
    if (pyIsOp(t, index, "(")) {
      open = index;
      index = pySkipGroup(t, index, to);
      close = index - 1;
    }
    const colon = pyFind(t, index, to, ":");
    const end = colon < 0 ? to : colon;
    const arrow = pyFind(t, index, end, "->");
    const returns = arrow < 0 ? "" : pyCompact(t, arrow + 1, end);
    const isMethod = scope?.kind === "class";
    emit(name, isMethod ? "method" : "function", depth, signature(open, close, returns, isMethod));
  };

  const classStatement = (head: number, to: number, indent: number, scope: PyBlock | undefined) => {
    const name = head + 1;
    const depth = scope ? scope.depth : 0;
    if (name >= to || !pyIsPlainName(t, name)) {
      // A nameless header still being typed: hide its body.
      stack.push({ indent, kind: "def", depth: depth + 1 });
      return;
    }
    let index = name + 1;
    if (pyIsOp(t, index, "[")) index = pySkipGroup(t, index, to);
    let bases = "";
    if (pyIsOp(t, index, "(")) {
      const after = pySkipGroup(t, index, to);
      bases = pyCompact(t, index + 1, after - 1);
      index = after;
    }
    emit(name, "class", depth, bases ? capDetail("(" + bases + ")") : undefined);
    const block: PyBlock = { indent, kind: "class", depth: depth + 1 };
    stack.push(block);
    const colon = pyFind(t, index, to, ":");
    if (colon >= 0 && colon + 1 < to) simpleStatements(colon + 1, to, block);
  };

  const assignment = (from: number, to: number, scope: PyBlock | undefined) => {
    if (from >= to) return;
    const inClass = scope?.kind === "class";
    const depth = scope ? scope.depth : 0;
    // PEP 695 alias: type Vector = list[float]
    if (pyText(t, from) === "type" && pyIsPlainName(t, from + 1)) {
      let index = from + 2;
      if (pyIsOp(t, index, "[")) index = pySkipGroup(t, index, to);
      if (pyIsOp(t, index, "=")) {
        emit(from + 1, "type", depth, pyAliasDetail(t, index + 1, to));
        return;
      }
    }
    // Annotated: name: T [= value]. Dataclass and pydantic fields have no value.
    if (pyIsPlainName(t, from) && pyIsOp(t, from + 1, ":")) {
      const equals = pyFind(t, from + 2, to, "=");
      const annotation = pyCompact(t, from + 2, equals < 0 ? to : equals);
      if (inClass) emit(from, "field", depth, annotation);
      else if (/(?:^|\.)TypeAlias$/.test(annotation)) {
        emit(from, "type", depth, equals < 0 ? undefined : pyAliasDetail(t, equals + 1, to));
      } else emit(from, pyModuleKind(t, from, equals < 0 ? -1 : equals + 1, to), depth, annotation);
      return;
    }
    // a = b = value and a, *rest = value; augmented assignments use other
    // operators and bind nothing new.
    const targets: Array<[number, number]> = [];
    let start = from;
    for (const equal of pyFindAll(t, from, to, "=")) {
      // Lambda defaults use "=" too; from the lambda on, it is all value.
      if (pyHasName(t, start, equal, "lambda")) break;
      targets.push([start, equal]);
      start = equal + 1;
    }
    for (const [target, equal] of targets) {
      const names: number[] = [];
      pyTargets(t, target, equal, names);
      for (const name of names) emit(name, inClass ? "field" : pyModuleKind(t, name, start, to), depth);
    }
  };

  const simpleStatements = (from: number, to: number, scope: PyBlock | undefined) => {
    for (const [start, stop] of pySplit(t, from, to, ";")) assignment(start, stop, scope);
  };

  // match and case are soft keywords: headers only when a subject or pattern
  // and a block colon follow, unlike match = re.match(...) or match.group().
  const isSoftBlock = (head: number, to: number): boolean => {
    const word = pyText(t, head);
    if ((word !== "match" && word !== "case") || head + 1 >= to) return false;
    const next = head + 1;
    if (t.kind[next] === PY_OP && !["(", "[", "{", "-", "*", "~"].includes(pyText(t, next))) return false;
    return pyFind(t, next, to, ":") >= 0;
  };

  for (const line of t.lines) {
    while (stack.length > 0 && stack[stack.length - 1].indent >= line.indent) stack.pop();
    let scope: PyBlock | undefined;
    for (let index = stack.length - 1; index >= 0 && !scope; index -= 1) {
      if (stack[index].kind !== "block") scope = stack[index];
    }
    if (scope?.kind === "def") {
      decorators = [];
      continue;
    }
    const { from, to, indent } = line;
    if (pyIsOp(t, from, "@")) {
      decorators.push([from + 1, to]);
      continue;
    }
    const head = pyText(t, from) === "async" && t.kind[from] === PY_NAME ? from + 1 : from;
    const keyword = t.kind[head] === PY_NAME ? pyText(t, head) : "";
    if (keyword === "def") defStatement(head, to, indent, scope);
    else if (keyword === "class") classStatement(head, to, indent, scope);
    else if (PY_BLOCK_KEYWORDS.has(keyword) || isSoftBlock(head, to)) {
      stack.push({ indent, kind: "block", depth: scope ? scope.depth : 0 });
      const colon = pyFind(t, head, to, ":");
      if (colon >= 0 && colon + 1 < to) simpleStatements(colon + 1, to, scope);
    } else simpleStatements(from, to, scope);
    decorators = [];
  }
  return symbols;
}

export function extractCodeSymbols(path: string, text: string): CodeSymbol[] {
  if (extOf(path) === "go") return extractGoSymbols(text);
  if (extOf(path) === "py" || extOf(path) === "pyi") return extractPythonSymbols(text);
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
