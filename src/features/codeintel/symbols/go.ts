import type { CodeSymbol, CodeSymbolKind } from "./types";
import {
  identCharLength,
  isAsciiDigit,
  newTokenArrays,
  pushToken,
  joinTokens,
  symbolCollector,
  type TokenArrays,
} from "./shared";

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

export function extractGoSymbols(text: string): CodeSymbol[] {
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
