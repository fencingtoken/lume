// Go definition and hover resolution without a language server.
//
// Cursor and scope analysis (goScope.ts) runs on the current, possibly
// unsaved text. Everything outside that text comes from the native package
// index through injected GoNavDeps: import resolution, per-directory
// declaration queries and package entry files. Types travel as source text
// ("*http.Client") together with the file that wrote them, because a type name
// means different things in different files: unqualified names belong to the
// declaring file's package and qualifiers follow that file's imports. When the
// type behind a selector cannot be determined, the resolver falls back to
// name-only candidates flagged as approximate instead of reporting nothing.
import type { GoImportResolution, GoPackageEntry, GoSymbolHit } from "@/types";
import {
  blankGoSource,
  enclosingGoFunc,
  findGoBinding,
  goCursorAt,
  goElemType,
  goTypeBase,
  guessGoPackageName,
  parseGoImportSpecs,
} from "./goScope";
import type { GoBinding, GoCursor, GoImportSpec } from "./goScope";

export interface GoNavDeps {
  resolveImport(importPath: string, fromFile: string): Promise<GoImportResolution>;
  resolveQualifier(qualifier: string, fromFile: string): Promise<GoImportResolution | null>;
  findSymbols(
    dir: string,
    name: string,
    options: { includeMethods: boolean; owner?: string; includeTests?: boolean },
  ): Promise<GoSymbolHit[]>;
  packageEntry(dir: string): Promise<GoPackageEntry | null>;
  /** Regex search over *.go files in the workspace roots (fallback only). */
  searchWorkspace(
    pattern: string,
  ): Promise<{ path: string; line: number; column: number; preview: string; relPath: string }[]>;
  /** Workspace roots, to decide whether a hit is external and to shorten labels. */
  workspaceRoots?: string[];
}

export interface GoNavRequest {
  /** Absolute path of the Go file. */
  path: string;
  /** Current editor text, which may differ from the file on disk. */
  text: string;
  /** Cursor offset into text (UTF-16 units). */
  offset: number;
}

export interface GoLocation {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  /** Outside the workspace roots (stdlib, module cache, go.work module elsewhere). */
  external: boolean;
  /**
   * func | method | type | var | const | field | interfaceMethod | param |
   * result | receiver | label | package | import | builtin
   */
  kind: string;
  name: string;
  signature?: string;
  doc?: string;
  owner?: string;
  platformMatch?: boolean;
  /** "net/http · client.go:590" for external hits, else "internal/cfg/cfg.go:12". */
  detail: string;
}

export type GoDefinitionResult =
  | { kind: "none" }
  // approximate: the locations came from a name-only fallback (type unknown).
  | { kind: "locations"; locations: GoLocation[]; approximate: boolean };

export interface GoHoverInfo {
  name: string;
  kind: string;
  signature: string;
  doc?: string;
  location?: GoLocation;
  /** The best of several name-only candidates; the signature may be wrong. */
  approximate?: boolean;
}

export interface GoResolver {
  definition(request: GoNavRequest): Promise<GoDefinitionResult>;
  hover(request: GoNavRequest): Promise<GoHoverInfo | null>;
}

export interface GoResolverOptions {
  /** Lifetime of cached native lookups in milliseconds (default 30 s). */
  ttlMs?: number;
  /** Entries per cache before the oldest are dropped (default 400). */
  maxEntries?: number;
  /** Clock override for tests. */
  now?: () => number;
}

const MAX_LOCATIONS = 20;
/** Bounds recursive type inference through initializers and embedded types. */
const MAX_DEPTH = 6;

const PREDECLARED = new Set([
  "append", "cap", "clear", "close", "complex", "copy", "delete", "imag", "len", "make", "max",
  "min", "new", "panic", "print", "println", "real", "recover",
  "bool", "byte", "comparable", "complex64", "complex128", "error", "float32", "float64", "int",
  "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16", "uint32",
  "uint64", "uintptr", "any",
  "true", "false", "iota", "nil",
]);

const TYPE_KEYWORDS = new Set(["chan", "func", "map", "struct", "interface"]);

const KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
  "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select",
  "struct", "switch", "type", "var",
]);

// ---------------------------------------------------------------------------
// Text and path helpers
// ---------------------------------------------------------------------------

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  if (index < 0) return ".";
  return index === 0 ? "/" : path.slice(0, index);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isTestPath(path: string): boolean {
  return path.endsWith("_test.go");
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Index of the quote closing the literal opened at start (or text.length). */
function skipLiteral(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\" && quote !== "`") {
      i++;
      continue;
    }
    if (text[i] === quote || (text[i] === "\n" && quote !== "`")) return i;
  }
  return text.length;
}

/** Index of the bracket closing text[open], skipping literals; -1 when unbalanced. */
function matchClose(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") i = skipLiteral(text, i);
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/** Split at commas outside brackets and literals; empty parts are dropped. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") i = skipLiteral(text, i);
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

function namedParam(part: string): { name: string; type: string } | null {
  const match = /^([A-Za-z_]\w*)\s+(\S[\s\S]*)$/.exec(part);
  if (!match || TYPE_KEYWORDS.has(match[1])) return null;
  return { name: match[1], type: match[2].trim() };
}

/** Types of a parameter list body, expanding grouped names ("a, b int"). */
function paramTypes(list: string): string[] {
  const parts = splitTopLevel(list);
  if (!parts.some((part) => namedParam(part) !== null)) return parts;
  const types: string[] = new Array(parts.length);
  let pending = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const named = namedParam(parts[i]);
    if (named) pending = named.type;
    types[i] = pending;
  }
  return types;
}

/** Result types of a func result list: "(*Response, error)", "(n int, err error)", "error". */
function goResultTypes(results: string | null | undefined): string[] {
  const text = (results ?? "").trim();
  if (!text) return [];
  if (text.startsWith("(") && matchClose(text, 0) === text.length - 1) {
    return paramTypes(text.slice(1, -1));
  }
  return [text];
}

/** Result list of a func type or signature: "func(x int) (*T, error)" -> "(*T, error)". */
function funcTypeResults(type: string): string | null {
  const text = type.trim();
  const head = /^func\s*/.exec(text);
  if (!head || text[head[0].length] !== "(") return null;
  const close = matchClose(text, head[0].length);
  return close < 0 ? null : text.slice(close + 1).trim();
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** 1-based line and UTF-16 column of an offset. */
function positionAt(starts: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - starts[low] + 1 };
}

// ---------------------------------------------------------------------------
// Declarations of the current (possibly unsaved) editor text
// ---------------------------------------------------------------------------

/**
 * A declaration found in the editor text, shaped like a native GoSymbolHit.
 * The native index reads files from disk, so for the current file this scan
 * is the source of truth and disk hits for that path are ignored.
 */
interface TextDecl {
  name: string;
  /** func | method | type | var | const | field | interfaceMethod */
  kind: string;
  owner?: string;
  offset: number;
  line: number;
  column: number;
  signature: string;
  typeExpr?: string;
  /** Initializer of a var/const spec, for type inference. */
  initExpr?: string;
  /** Result index when several names share one multi-value initializer. */
  initIndex?: number;
  embedded?: boolean;
  doc?: string;
}

type DeclDraft = Omit<TextDecl, "line" | "column" | "doc">;

const IDENT_AT = /^[A-Za-z_]\w*/;

function skipSpace(text: string, pos: number): number {
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) pos++;
  return pos;
}

/** First non-blank offset of every line starting at bracket depth 0 within [from, to). */
function lineHeads(blank: string, from: number, to: number): number[] {
  const heads: number[] = [];
  let depth = 0;
  let lineStart = true;
  for (let i = from; i < to; i++) {
    const ch = blank[i];
    if (ch === "\n") {
      lineStart = true;
      continue;
    }
    if (lineStart && ch !== " " && ch !== "\t" && ch !== "\r") {
      lineStart = false;
      if (depth === 0) heads.push(i);
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
  }
  return heads;
}

/** End of the spec starting at start: the first newline or ";" at depth 0. */
function specEnd(blank: string, start: number, limit: number): number {
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const ch = blank[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if ((ch === "\n" || ch === ";") && depth <= 0) return i;
  }
  return limit;
}

/** Original text of [start, end) without trailing blanked comments. */
function codeSlice(text: string, blank: string, start: number, end: number): string {
  let last = end - 1;
  while (last >= start && /\s/.test(blank[last])) last--;
  return text.slice(start, last + 1).trim();
}

/** Offset of the assignment "=" at depth 0, ignoring ==, !=, <=, >= and :=. */
function assignIndex(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "=" && depth === 0 && text[i + 1] !== "=" && !"!<>=:".includes(text[i - 1] ?? "")) {
      return i;
    }
  }
  return -1;
}

/** Receiver base type: "c *List[T]" -> "List". */
function receiverBase(receiver: string): string | undefined {
  return /\*?\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*$/.exec(receiver.trim())?.[1];
}

/** End of a func result list: the body brace, the end of the line or of the text. */
function funcResultsEnd(blank: string, from: number): number {
  let i = from;
  while (i < blank.length) {
    const ch = blank[i];
    if (ch === "\n") return i;
    if (ch === "(" || ch === "[" || ch === "{") {
      const typeBrace = ch === "{" && /\b(?:struct|interface)\s*$/.test(blank.slice(Math.max(from, i - 12), i));
      if (ch === "{" && !typeBrace) return i;
      const close = matchClose(blank, i);
      if (close < 0) return blank.length;
      i = close + 1;
      continue;
    }
    i++;
  }
  return i;
}

function parseFuncDecl(blank: string, at: number, push: (draft: DeclDraft) => void): void {
  let pos = skipSpace(blank, at + 4);
  let owner: string | undefined;
  if (blank[pos] === "(") {
    const close = matchClose(blank, pos);
    if (close < 0) return;
    owner = receiverBase(blank.slice(pos + 1, close));
    pos = skipSpace(blank, close + 1);
  }
  const name = IDENT_AT.exec(blank.slice(pos, pos + 256))?.[0];
  if (!name) return;
  const nameAt = pos;
  pos += name.length;
  if (blank[pos] === "[") pos = matchClose(blank, pos) + 1;
  pos = skipSpace(blank, pos);
  if (pos <= 0 || blank[pos] !== "(") return;
  const paramsClose = matchClose(blank, pos);
  if (paramsClose < 0) return;
  const end = funcResultsEnd(blank, paramsClose + 1);
  push({
    name,
    kind: owner ? "method" : "func",
    owner,
    offset: nameAt,
    signature: collapse(blank.slice(at, end)),
    typeExpr: collapse(blank.slice(paramsClose + 1, end)),
  });
}

function parseMembers(
  blank: string,
  open: number,
  close: number,
  owner: string,
  isInterface: boolean,
  push: (draft: DeclDraft) => void,
): void {
  for (const head of lineHeads(blank, open + 1, close)) {
    const end = specEnd(blank, head, close);
    // Struct tags are string literals; drop them with everything after.
    const line = blank.slice(head, end).replace(/\s*[`"][\s\S]*$/, "").trim();
    if (!line || /[|~]/.test(line)) continue;
    const embedded = /^\*?\s*(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)(?:\[.*\])?$/.exec(line);
    if (embedded) {
      push({
        name: embedded[1],
        // Matches the native scanner: embedded interfaces are fields too.
        kind: "field",
        owner,
        offset: head + line.lastIndexOf(embedded[1]),
        signature: line,
        typeExpr: line,
        embedded: true,
      });
      continue;
    }
    if (isInterface) {
      const method = /^([A-Za-z_]\w*)\s*\(/.exec(line);
      if (!method) continue;
      const paramsClose = matchClose(blank, head + method[0].length - 1);
      push({
        name: method[1],
        kind: "interfaceMethod",
        owner,
        offset: head,
        signature: collapse(line),
        typeExpr: paramsClose > 0 && paramsClose < end ? collapse(blank.slice(paramsClose + 1, end)) : "",
      });
      continue;
    }
    const field = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s+(\S[\s\S]*)$/.exec(line);
    if (!field) continue;
    const type = collapse(field[2]);
    let search = head;
    for (const name of field[1].split(",").map((part) => part.trim())) {
      const offset = blank.indexOf(name, search);
      search = offset + name.length;
      push({ name, kind: "field", owner, offset, signature: name + " " + type, typeExpr: type });
    }
  }
}

function parseTypeSpec(blank: string, at: number, end: number, push: (draft: DeclDraft) => void): void {
  const name = IDENT_AT.exec(blank.slice(at, end))?.[0];
  if (!name) return;
  let pos = at + name.length;
  let params = "";
  // gofmt separates an array type from the name ("type A [4]int") but not
  // type parameters ("type List[T any] struct").
  if (blank[pos] === "[") {
    const close = matchClose(blank, pos);
    if (close < 0 || close >= end) return;
    params = collapse(blank.slice(pos, close + 1));
    pos = close + 1;
  }
  const rest = collapse(blank.slice(pos, end));
  const shape = /^(struct|interface)\b/.exec(rest)?.[1];
  const typeExpr = rest.startsWith("=") ? "= " + rest.slice(1).trim() : (shape ?? rest);
  push({ name, kind: "type", offset: at, signature: "type " + name + params + " " + typeExpr, typeExpr });
  const brace = blank.indexOf("{", pos);
  if (shape && brace >= 0 && brace < end) {
    const close = matchClose(blank, brace);
    if (close > brace) parseMembers(blank, brace, close, name, shape === "interface", push);
  }
}

interface ValueSpecState {
  type: string;
  inits: string[];
}

function parseValueSpec(
  text: string,
  blank: string,
  at: number,
  end: number,
  kind: "var" | "const",
  previous: ValueSpecState | null,
  push: (draft: DeclDraft) => void,
): ValueSpecState | null {
  const names = /^[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*/.exec(blank.slice(at, end))?.[0];
  if (!names) return previous;
  const restAt = at + names.length;
  const eq = assignIndex(blank.slice(restAt, end));
  let type = collapse(blank.slice(restAt, eq < 0 ? end : restAt + eq));
  let inits = eq < 0 ? [] : splitTopLevel(codeSlice(text, blank, restAt + eq + 1, end));
  // An omitted const expression list repeats the previous one, type included.
  if (kind === "const" && !type && inits.length === 0 && previous) {
    type = previous.type;
    inits = previous.inits;
  }
  const list = names.split(",").map((part) => part.trim());
  let search = at;
  list.forEach((name, index) => {
    const offset = blank.indexOf(name, search);
    search = offset + name.length;
    const shared = inits.length === 1 && list.length > 1;
    const init = inits.length === list.length ? inits[index] : shared ? inits[0] : undefined;
    const shown = init && (kind === "const" || !type) ? " = " + clip(collapse(init), 80) : "";
    push({
      name,
      kind,
      offset,
      signature: kind + " " + name + (type ? " " + type : "") + shown,
      typeExpr: type || undefined,
      initExpr: init,
      initIndex: shared ? index : undefined,
    });
  });
  return { type, inits };
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

const DIRECTIVE = /^\/\/(?:go:|line |export |nolint|\+build)/;

/** Line comments directly above a 1-based line, without markers and directives. */
function docAbove(lines: string[], line: number): string | undefined {
  const docs: string[] = [];
  for (let index = line - 2; index >= 0; index--) {
    const trimmed = lines[index].trim();
    if (!trimmed.startsWith("//")) break;
    if (DIRECTIVE.test(trimmed)) continue;
    docs.unshift(trimmed.replace(/^\/\/ ?/, ""));
  }
  const doc = docs.join("\n").trim();
  return doc || undefined;
}

/** Package-level declarations, fields and methods of one Go source text. */
function scanTextDecls(text: string, blank: string): TextDecl[] {
  const drafts: DeclDraft[] = [];
  const push = (draft: DeclDraft) => {
    if (draft.offset >= 0) drafts.push(draft);
  };
  for (const head of lineHeads(blank, 0, blank.length)) {
    const keyword = /^(func|type|var|const)\b/.exec(blank.slice(head, head + 6))?.[1];
    if (!keyword) continue;
    if (keyword === "func") {
      parseFuncDecl(blank, head, push);
      continue;
    }
    const pos = skipSpace(blank, head + keyword.length);
    const groupClose = blank[pos] === "(" ? matchClose(blank, pos) : -1;
    const specs =
      groupClose > pos
        ? lineHeads(blank, pos + 1, groupClose).map((at) => [at, specEnd(blank, at, groupClose)])
        : [[pos, specEnd(blank, pos, blank.length)]];
    let previous: ValueSpecState | null = null;
    for (const [at, end] of specs) {
      if (keyword === "type") parseTypeSpec(blank, at, end, push);
      else previous = parseValueSpec(text, blank, at, end, keyword as "var" | "const", previous, push);
    }
  }
  const starts = lineStarts(text);
  const lines = text.split("\n");
  return drafts.map((draft) => {
    const { line, column } = positionAt(starts, draft.offset);
    // A member written on its owner's line (type T struct{ a int }) has no
    // comment of its own: the one above documents the type.
    const lead = blank.slice(starts[line - 1], draft.offset);
    const own = !draft.owner || /^[\s\w,.*]*$/.test(lead);
    return { ...draft, line, column, doc: own ? docAbove(lines, line) : undefined };
  });
}

// ---------------------------------------------------------------------------
// Expressions: an operand followed by selectors, calls, indexes and literals
// ---------------------------------------------------------------------------

type ExprHead =
  | { kind: "ident"; name: string }
  /** Composite literal type written inline: []T, [4]T, map[K]V, struct{...}. */
  | { kind: "typeLit"; text: string }
  /** Function literal; text is its func type. */
  | { kind: "funcLit"; text: string }
  | { kind: "paren"; text: string }
  | { kind: "basic"; type: string };

type ExprStep =
  | { op: "select"; name: string }
  | { op: "call"; args: string }
  | { op: "index"; text: string }
  | { op: "assert"; type: string }
  | { op: "composite" };

interface ParsedExpr {
  /** Prefix operators in source order: & * <- ! - + ^ */
  unary: string[];
  head: ExprHead;
  steps: ExprStep[];
  /** Text after the operand, e.g. "+ 1" or "== nil". */
  rest: string;
}

/** End of a type expression starting at pos (composite literal types only). */
function typeLitEnd(text: string, pos: number): number {
  for (let guard = 0; guard < 32; guard++) {
    pos = skipSpace(text, pos);
    if (text[pos] === "*") {
      pos++;
      continue;
    }
    if (text[pos] === "[" || text.startsWith("map[", pos)) {
      const close = matchClose(text, text[pos] === "[" ? pos : pos + 3);
      if (close < 0) return -1;
      pos = close + 1;
      continue;
    }
    const shape = /^(?:struct|interface)\s*\{/.exec(text.slice(pos, pos + 16));
    if (shape) {
      const close = matchClose(text, pos + shape[0].length - 1);
      return close < 0 ? -1 : close + 1;
    }
    const name = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?/.exec(text.slice(pos, pos + 256));
    if (!name) return -1;
    pos += name[0].length;
    if (text[pos] === "[") {
      const close = matchClose(text, pos);
      if (close < 0) return -1;
      pos = close + 1;
    }
    return pos;
  }
  return -1;
}

function parseHead(text: string): { head: ExprHead; end: number } | null {
  const ch = text[0];
  if (ch === '"' || ch === "`") return { head: { kind: "basic", type: "string" }, end: skipLiteral(text, 0) + 1 };
  if (ch === "'") return { head: { kind: "basic", type: "rune" }, end: skipLiteral(text, 0) + 1 };
  const number = /^(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(\.[\d_]*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)(i)?/.exec(text);
  if (number) {
    const float = number[1] !== undefined || /^\.|[eE]/.test(number[0]);
    const type = number[2] ? "complex128" : float && !/^0[xX]/.test(number[0]) ? "float64" : "int";
    return { head: { kind: "basic", type }, end: number[0].length };
  }
  if (ch === "(") {
    const close = matchClose(text, 0);
    return close < 0 ? null : { head: { kind: "paren", text: text.slice(1, close) }, end: close + 1 };
  }
  if (/^func\s*\(/.test(text)) {
    const paramsClose = matchClose(text, text.indexOf("("));
    if (paramsClose < 0) return null;
    const typeEnd = funcResultsEnd(text, paramsClose + 1);
    const funcType = collapse(text.slice(0, typeEnd));
    const bodyClose = text[typeEnd] === "{" ? matchClose(text, typeEnd) : -1;
    return { head: { kind: "funcLit", text: funcType }, end: bodyClose < 0 ? text.length : bodyClose + 1 };
  }
  if (ch === "[" || /^(?:map\[|struct\s*\{)/.test(text)) {
    const end = typeLitEnd(text, 0);
    return end < 0 ? null : { head: { kind: "typeLit", text: collapse(text.slice(0, end)) }, end };
  }
  const name = IDENT_AT.exec(text)?.[0];
  return name ? { head: { kind: "ident", name }, end: name.length } : null;
}

function parseExpr(source: string): ParsedExpr | null {
  let text = source.trim();
  const unary: string[] = [];
  for (let guard = 0; guard < 8; guard++) {
    if (text.startsWith("<-")) unary.push("<-");
    else if (/^[&*!^+-]/.test(text) && !text.startsWith("&&")) unary.push(text[0]);
    else break;
    text = text.slice(unary[unary.length - 1].length).trimStart();
  }
  const parsed = parseHead(text);
  if (!parsed) return null;
  const steps: ExprStep[] = [];
  let pos = parsed.end;
  while (pos < text.length) {
    let next = pos;
    while (/\s/.test(text[next] ?? "")) next++;
    if (text[next] === ".") {
      // Selector chains may continue on the next line after a trailing dot.
      let after = next + 1;
      while (/\s/.test(text[after] ?? "")) after++;
      if (text[after] === "(") {
        const close = matchClose(text, after);
        if (close < 0) break;
        steps.push({ op: "assert", type: collapse(text.slice(after + 1, close)) });
        pos = close + 1;
        continue;
      }
      const name = IDENT_AT.exec(text.slice(after, after + 256))?.[0];
      if (!name) break;
      steps.push({ op: "select", name });
      pos = after + name.length;
      continue;
    }
    const ch = text[pos];
    if (ch !== "(" && ch !== "[" && ch !== "{") break;
    const close = matchClose(text, pos);
    if (close < 0) break;
    const inner = text.slice(pos + 1, close);
    steps.push(ch === "(" ? { op: "call", args: inner } : ch === "[" ? { op: "index", text: inner } : { op: "composite" });
    pos = close + 1;
  }
  return { unary, head: parsed.head, steps, rest: text.slice(pos).trim() };
}

// ---------------------------------------------------------------------------
// Resolver state, cached native lookups and locations
// ---------------------------------------------------------------------------

interface Memo<V> {
  get(key: string, load: () => Promise<V>): Promise<V>;
}

/**
 * Promise memo with a TTL and an insertion-order size bound. Concurrent
 * lookups share one native call. Failed calls are forgotten, so a command
 * missing from an older native build is retried later rather than cached.
 */
function createMemo<V>(ttlMs: number, maxEntries: number, now: () => number): Memo<V> {
  const entries = new Map<string, { at: number; value: Promise<V> }>();
  return {
    get(key, load) {
      const time = now();
      const cached = entries.get(key);
      if (cached && time - cached.at < ttlMs) return cached.value;
      entries.delete(key);
      const value = Promise.resolve().then(load);
      entries.set(key, { at: time, value });
      value.catch(() => {
        if (entries.get(key)?.value === value) entries.delete(key);
      });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return value;
    },
  };
}

type SearchRow = { path: string; line: number; column: number; preview: string; relPath: string };

/** A Go type as written in some file; that file decides what its names mean. */
interface TypeRef {
  expr: string;
  file: string;
}

/** A resolved package directory. */
interface PkgRef {
  dir: string;
  external: boolean;
  importPath: string;
  name?: string;
}

/** A declaration hit from the native index or from the editor text. */
interface Hit extends GoSymbolHit {
  initExpr?: string;
  initIndex?: number;
}

/** What an expression denotes while a selector chain is evaluated. */
type Val =
  | { kind: "value"; type: TypeRef }
  | { kind: "type"; type: TypeRef }
  | { kind: "pkg"; pkg: PkgRef }
  | { kind: "func"; results: string; file: string; builtin?: string };

interface TextScan {
  text: string;
  blank: string;
  decls: TextDecl[];
  imports: GoImportSpec[];
  starts: number[];
}

interface Shared {
  deps: GoNavDeps;
  roots: string[];
  imports: Memo<GoImportResolution | null>;
  qualifiers: Memo<GoImportResolution | null>;
  symbols: Memo<GoSymbolHit[]>;
  entries: Memo<GoPackageEntry | null>;
  searches: Memo<SearchRow[]>;
  /** Package directory -> import path, for location labels. */
  dirLabels: Map<string, string>;
  /** Package directory -> package clause name, for type display. */
  dirNames: Map<string, string>;
  /** The last scanned editor text; hovers repeat on the same document. */
  scan: TextScan | null;
}

/** One request: the editor text plus the shared caches. */
interface Env extends TextScan {
  shared: Shared;
  req: GoNavRequest;
  dir: string;
  tests: boolean;
}

function createEnv(shared: Shared, req: GoNavRequest): Env {
  let scan = shared.scan;
  if (!scan || scan.text !== req.text) {
    const blank = blankGoSource(req.text);
    scan = {
      text: req.text,
      blank,
      decls: scanTextDecls(req.text, blank),
      imports: parseGoImportSpecs(req.text),
      starts: lineStarts(req.text),
    };
    shared.scan = scan;
  }
  return { ...scan, shared, req, dir: dirname(req.path), tests: isTestPath(req.path) };
}

function remember(map: Map<string, string>, key: string, value: string): void {
  if (map.size > 2000) map.clear();
  map.set(key, value);
}

function toPkg(shared: Shared, resolution: GoImportResolution | null | undefined): PkgRef | null {
  if (!resolution?.dir) return null;
  remember(shared.dirLabels, resolution.dir, resolution.importPath);
  if (resolution.packageName) remember(shared.dirNames, resolution.dir, resolution.packageName);
  return {
    dir: resolution.dir,
    external: resolution.external,
    importPath: resolution.importPath,
    name: resolution.packageName ?? undefined,
  };
}

/** Import resolution depends on the importing directory (go.mod, vendor), not the file. */
function importPkg(env: Env, importPath: string): Promise<PkgRef | null> {
  const { shared } = env;
  return shared.imports
    .get(env.dir + "\0" + importPath, () => shared.deps.resolveImport(importPath, env.req.path))
    .then((resolution) => toPkg(shared, resolution), () => null);
}

function symbols(
  env: Env,
  dir: string,
  name: string,
  options: { includeMethods: boolean; owner?: string; includeTests?: boolean },
): Promise<Hit[]> {
  const { shared } = env;
  const query: { includeMethods: boolean; owner?: string; includeTests?: boolean } = {
    includeMethods: options.includeMethods,
  };
  if (options.owner !== undefined) query.owner = options.owner;
  if (options.includeTests) query.includeTests = true;
  const key = [dir, name, query.owner ?? "", query.includeMethods ? 1 : 0, query.includeTests ? 1 : 0].join("\0");
  return shared.symbols
    .get(key, () => shared.deps.findSymbols(dir, name, query))
    .then((hits) => (Array.isArray(hits) ? hits : []), () => []);
}

function packageEntry(env: Env, dir: string): Promise<GoPackageEntry | null> {
  const { shared } = env;
  return shared.entries.get(dir, () => shared.deps.packageEntry(dir)).catch(() => null);
}

function searchRows(env: Env, pattern: string): Promise<SearchRow[]> {
  const { shared } = env;
  return shared.searches
    .get(pattern, () => shared.deps.searchWorkspace(pattern))
    .then((rows) => (Array.isArray(rows) ? rows : []), () => []);
}

function rootFor(roots: string[], path: string): string | null {
  let best: string | null = null;
  for (const raw of roots) {
    const root = raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
    if ((path === root || path.startsWith(root + "/")) && (best === null || root.length > best.length)) {
      best = root;
    }
  }
  return best;
}

function isExternal(env: Env, path: string, hint?: boolean): boolean {
  const roots = env.shared.roots;
  return roots.length > 0 ? rootFor(roots, path) === null : (hint ?? false);
}

/** Import-path-like label for a package directory outside the workspace. */
function guessImportPath(dir: string): string {
  const cached = /\/pkg\/mod\/(.+)$/.exec(dir);
  if (cached) {
    // Module cache paths escape upper-case letters as "!x" and carry @version.
    return cached[1].replace(/@[^/]+/, "").replace(/!([a-z])/g, (_, letter: string) => letter.toUpperCase());
  }
  const vendor = dir.lastIndexOf("/vendor/");
  if (vendor >= 0) return dir.slice(vendor + 8);
  const src = dir.lastIndexOf("/src/");
  return src >= 0 ? dir.slice(src + 5) : basename(dir);
}

function detail(env: Env, path: string, line: number, external: boolean): string {
  if (external) {
    const dir = dirname(path);
    return (env.shared.dirLabels.get(dir) ?? guessImportPath(dir)) + " · " + basename(path) + ":" + line;
  }
  const root = rootFor(env.shared.roots, path);
  const rel = root !== null && path.length > root.length + 1 ? path.slice(root.length + 1) : basename(path);
  return rel + ":" + line;
}

function hitLocation(env: Env, hit: Hit, name: string, kind?: string, external?: boolean): GoLocation {
  const ext = isExternal(env, hit.path, external);
  const location: GoLocation = {
    path: hit.path,
    line: hit.line,
    column: hit.column,
    external: ext,
    kind: kind ?? hit.kind,
    name,
    detail: detail(env, hit.path, hit.line, ext),
  };
  let signature = hit.signature || hit.preview;
  if (hit.kind === "field" && hit.typeExpr) {
    signature = "field " + (hit.embedded ? hit.typeExpr : name + " " + hit.typeExpr);
  } else if (hit.kind === "interfaceMethod" && hit.owner && signature && !signature.startsWith("func")) {
    // Interface methods are declared without receivers; name the interface.
    signature = "func (" + hit.owner + ") " + signature;
  }
  if (signature) location.signature = signature;
  if (hit.doc) location.doc = hit.doc;
  if (hit.owner) location.owner = hit.owner;
  if (typeof hit.platformMatch === "boolean") location.platformMatch = hit.platformMatch;
  return location;
}

/** A location in the current editor text. */
function textLocation(env: Env, offset: number, name: string, kind: string, signature?: string, doc?: string): GoLocation {
  const { line, column } = positionAt(env.starts, offset);
  const location: GoLocation = {
    path: env.req.path,
    line,
    column,
    external: isExternal(env, env.req.path, false),
    kind,
    name,
    detail: detail(env, env.req.path, line, false),
  };
  if (signature) location.signature = signature;
  if (doc) location.doc = doc;
  return location;
}

function textHit(env: Env, decl: TextDecl): Hit {
  return {
    path: env.req.path,
    line: decl.line,
    column: decl.column,
    preview: decl.signature,
    kind: decl.kind,
    owner: decl.owner ?? null,
    signature: decl.signature,
    typeExpr: decl.typeExpr ?? null,
    doc: decl.doc ?? null,
    embedded: decl.embedded,
    test: env.tests,
    initExpr: decl.initExpr,
    initIndex: decl.initIndex,
  };
}

const TOP_LEVEL_KINDS = new Set(["func", "type", "var", "const"]);

function topLevelText(env: Env, name: string): TextDecl[] {
  return env.decls.filter((decl) => decl.name === name && TOP_LEVEL_KINDS.has(decl.kind));
}

/** Imports of the current text that can bind a package name. */
function namedImports(env: Env): GoImportSpec[] {
  return env.imports.filter((spec) => spec.alias !== "_" && spec.alias !== ".");
}

/** Sync part of the import-name lookup: explicit alias or import path guess. */
function importByName(env: Env, name: string): GoImportSpec | undefined {
  const specs = namedImports(env);
  return (
    specs.find((spec) => spec.alias === name) ??
    specs.find((spec) => !spec.alias && guessGoPackageName(spec.path) === name)
  );
}

/** The import of the current text that provides a package name, resolved. */
async function currentImport(env: Env, name: string): Promise<{ spec: GoImportSpec; pkg: PkgRef | null } | null> {
  const direct = importByName(env, name);
  if (direct) return { spec: direct, pkg: await importPkg(env, direct.path) };
  // Package clauses need not match the import path (github.com/redis/go-redis/v9
  // is package redis), so ask the native side for the remaining unaliased imports.
  const unaliased = namedImports(env).filter((spec) => !spec.alias);
  const resolved = await Promise.all(unaliased.map((spec) => importPkg(env, spec.path)));
  const index = resolved.findIndex((pkg) => pkg?.name === name);
  return index < 0 ? null : { spec: unaliased[index], pkg: resolved[index] };
}

/** Resolve a package qualifier as written in file (the current text or a file on disk). */
async function qualifierPkg(env: Env, qualifier: string, file: string): Promise<PkgRef | null> {
  if (file === env.req.path) return (await currentImport(env, qualifier))?.pkg ?? null;
  const { shared } = env;
  const resolution = await shared.qualifiers
    .get(file + "\0" + qualifier, () => shared.deps.resolveQualifier(qualifier, file))
    .catch(() => null);
  return toPkg(shared, resolution);
}

// ---------------------------------------------------------------------------
// Type inference for selector chains
// ---------------------------------------------------------------------------

/** Where names are looked up: the current text at an offset, or a file on disk. */
interface Scope {
  file: string;
  /** Offset in the current text for local bindings; package level when absent. */
  offset?: number;
  /** Offset of the binding whose initializer is being inferred (x := x.Next()). */
  self?: number;
}

const BUILTIN_FUNCS = new Set([
  "append", "cap", "clear", "close", "complex", "copy", "delete", "imag", "len", "make", "max",
  "min", "new", "panic", "print", "println", "real", "recover",
]);

function valueOf(expr: string, file: string): Val {
  return { kind: "value", type: { expr, file } };
}

/** Initializer of an untyped package-level var/const as kept in a native signature. */
function initOf(hit: Hit, name: string): { init: string; index: number } | null {
  if (hit.initExpr) return { init: hit.initExpr, index: hit.initIndex ?? 0 };
  const match = /^(?:var|const)\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*=\s*([\s\S]+)$/.exec(hit.signature ?? "");
  if (!match || match[2].endsWith("…")) return null;
  const names = match[1].split(",").map((part) => part.trim());
  return { init: match[2], index: Math.max(0, names.indexOf(name)) };
}

/** What a declaration hit denotes when used in an expression. */
async function hitVal(env: Env, hit: Hit, name: string, depth: number): Promise<Val | null> {
  switch (hit.kind) {
    case "type":
      return { kind: "type", type: { expr: name, file: hit.path } };
    case "func":
    case "method":
    case "interfaceMethod":
      return { kind: "func", results: hit.typeExpr ?? "", file: hit.path };
    case "var":
    case "const":
    case "field": {
      if (hit.typeExpr) return valueOf(hit.typeExpr, hit.path);
      const init = initOf(hit, name);
      if (!init || depth > MAX_DEPTH) return null;
      // Package-level initializers only see package-level names.
      return exprVal(env, init.init, { file: hit.path }, init.index, depth + 1, false);
    }
    default:
      return null;
  }
}

async function bindingType(env: Env, binding: GoBinding, depth: number): Promise<TypeRef | null> {
  if (binding.typeExpr) return { expr: binding.typeExpr, file: env.req.path };
  if (!binding.initExpr || depth > MAX_DEPTH || binding.kind === "label") return null;
  // Names in the initializer are looked up where it is written, so that
  // "ctx, cancel := context.WithCancel(ctx)" sees the outer ctx.
  const written = env.req.text.indexOf(binding.initExpr.slice(0, 24), binding.offset + binding.name.length);
  const offset = written >= 0 && written - binding.offset < 4000 ? written : binding.offset;
  const scope: Scope = { file: env.req.path, offset, self: binding.offset };
  if (binding.kind === "range") {
    const operand = await exprVal(env, binding.initExpr, scope, 0, depth + 1, false);
    return operand?.kind === "value" ? elemType(env, operand.type, binding.rangeRole ?? "key", depth + 1) : null;
  }
  const val = await exprVal(env, binding.initExpr, scope, binding.initIndex ?? 0, depth + 1, false);
  return val?.kind === "value" ? val.type : null;
}

async function identVal(env: Env, name: string, scope: Scope, depth: number, qualifies: boolean): Promise<Val | null> {
  const current = scope.file === env.req.path;
  if (current && scope.offset !== undefined) {
    const binding = findGoBinding(env.req.text, name, scope.offset);
    if (binding && binding.offset !== scope.self) {
      if (binding.kind === "type") return { kind: "type", type: { expr: name, file: env.req.path } };
      const type = await bindingType(env, binding, depth + 1);
      return type ? { kind: "value", type } : null;
    }
  }
  const dir = dirname(scope.file);
  if (dir === env.dir) {
    const decl = topLevelText(env, name)[0];
    if (decl) return hitVal(env, textHit(env, decl), name, depth);
  }
  if (current && qualifies) {
    const spec = importByName(env, name);
    if (spec) {
      const pkg = await importPkg(env, spec.path);
      return pkg ? { kind: "pkg", pkg } : null;
    }
  }
  const hits = await symbols(env, dir, name, { includeMethods: false, includeTests: dir === env.dir && env.tests });
  const declared = hits.find((hit) => hit.path !== env.req.path);
  if (declared) return hitVal(env, declared, name, depth);
  // Only now pay for resolving every unaliased import: a package-level name
  // and an import name cannot coexist in one file.
  const pkg = qualifies ? await qualifierPkg(env, name, scope.file) : null;
  if (pkg) return { kind: "pkg", pkg };
  if (BUILTIN_FUNCS.has(name)) return { kind: "func", results: "", file: scope.file, builtin: name };
  if (name === "true" || name === "false") return valueOf("bool", scope.file);
  if (name === "iota") return valueOf("int", scope.file);
  if (PREDECLARED.has(name) && name !== "nil") return { kind: "type", type: { expr: name, file: scope.file } };
  return null;
}

function applyUnary(val: Val, op: string): Val | null {
  if (op === "&") return val.kind === "value" ? valueOf("*" + val.type.expr, val.type.file) : null;
  if (op === "*") {
    // (*T)(x) converts to a pointer type; *p dereferences a pointer value.
    if (val.kind === "type") return { kind: "type", type: { expr: "*" + val.type.expr, file: val.type.file } };
    if (val.kind !== "value") return null;
    const expr = val.type.expr.trim();
    return expr.startsWith("*") ? valueOf(expr.slice(1), val.type.file) : null;
  }
  if (op === "<-") {
    if (val.kind !== "value") return null;
    const elem = /^(?:<-\s*)?chan\b(?:\s*<-)?\s*([\s\S]+)$/.exec(val.type.expr.trim())?.[1];
    return elem ? valueOf(elem.trim(), val.type.file) : null;
  }
  if (op === "!") return val.kind === "value" ? valueOf("bool", val.type.file) : null;
  return val;
}

async function builtinCall(env: Env, name: string, args: string, scope: Scope, depth: number): Promise<Val | null> {
  const list = splitTopLevel(args);
  switch (name) {
    case "new":
      return list[0] ? valueOf("*" + list[0], scope.file) : null;
    case "make":
      return list[0] ? valueOf(list[0], scope.file) : null;
    case "append":
    case "min":
    case "max":
      return list[0] ? exprVal(env, list[0], scope, 0, depth + 1, false) : null;
    case "len":
    case "cap":
    case "copy":
      return valueOf("int", scope.file);
    case "complex":
      return valueOf("complex128", scope.file);
    case "real":
    case "imag":
      return valueOf("float64", scope.file);
    case "recover":
      return valueOf("any", scope.file);
    default:
      return null;
  }
}

async function applyStep(env: Env, val: Val, step: ExprStep, scope: Scope, index: number, depth: number): Promise<Val | null> {
  switch (step.op) {
    case "select": {
      if (val.kind === "pkg") {
        const hits = preferPlatform(await symbols(env, val.pkg.dir, step.name, { includeMethods: false }));
        return hits[0] ? hitVal(env, hits[0], step.name, depth + 1) : null;
      }
      if (val.kind !== "value" && val.kind !== "type") return null;
      const member = preferPlatform(await memberHits(env, val.type, step.name, depth + 1))[0];
      if (!member) return null;
      // T.Method is a method expression: a func value.
      if (val.kind === "type" && member.kind !== "method") return null;
      return hitVal(env, member, step.name, depth + 1);
    }
    case "call": {
      if (val.kind === "type") return { kind: "value", type: val.type };
      if (val.kind === "func") {
        if (val.builtin) return builtinCall(env, val.builtin, step.args, scope, depth);
        const result = goResultTypes(val.results)[index];
        return result ? valueOf(result, val.file) : null;
      }
      if (val.kind !== "value") return null;
      const funcType = await funcTypeOf(env, val.type, depth + 1);
      const result = funcType ? goResultTypes(funcTypeResults(funcType.expr))[index] : undefined;
      return result && funcType ? valueOf(result, funcType.file) : null;
    }
    case "index": {
      // Instantiating a generic func or type keeps what it denotes.
      if (val.kind === "func" || val.kind === "type") return val;
      if (val.kind !== "value") return null;
      if (isSliceExpr(step.text)) return val;
      const elem = await elemType(env, val.type, "index", depth + 1);
      return elem ? { kind: "value", type: elem } : null;
    }
    case "assert":
      return step.type === "type" ? null : valueOf(step.type, scope.file);
    case "composite":
      return val.kind === "type" ? { kind: "value", type: val.type } : null;
  }
}

/** T{...}, pkg.T{...} and instantiations name their type syntactically: no lookup. */
function compositeShortcut(head: ExprHead, steps: ExprStep[]): { type: string; next: number } | null {
  if (head.kind !== "ident") return null;
  let type = head.name;
  let k = 0;
  const first = steps[0];
  if (first?.op === "select") {
    type += "." + first.name;
    k++;
  }
  const generic = steps[k];
  if (generic?.op === "index") {
    type += "[" + collapse(generic.text) + "]";
    k++;
  }
  return steps[k]?.op === "composite" ? { type, next: k + 1 } : null;
}

/** a[i:j] (a colon outside nested brackets) rather than a[i]. */
function isSliceExpr(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") i = skipLiteral(text, i);
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === ":" && depth === 0) return true;
  }
  return false;
}

/**
 * Value, type, package or function an expression denotes. index picks one
 * result of a multi-value call; selected means a selector follows the whole
 * expression, so a bare identifier may name a package.
 */
async function exprVal(
  env: Env,
  source: string,
  scope: Scope,
  index: number,
  depth: number,
  selected: boolean,
): Promise<Val | null> {
  if (depth > MAX_DEPTH) return null;
  const parts = splitTopLevel(source);
  if (parts.length > 1) {
    // "a, b := x, y" handed over as one list: pick this name's expression.
    return parts[index] ? exprVal(env, parts[index], scope, 0, depth + 1, selected) : null;
  }
  const parsed = parseExpr(source);
  if (!parsed) return null;
  const { unary, head, steps, rest } = parsed;
  if (/^(?:==|!=|<=|>=|&&|\|\||<(?!-)|>)/.test(rest)) return valueOf("bool", scope.file);
  const lastIsCall = unary.length === 0 && steps[steps.length - 1]?.op === "call";
  // The second value of v, ok := m[k] / x.(T) / <-ch.
  if (index > 0 && !lastIsCall) return index === 1 ? valueOf("bool", scope.file) : null;
  let val: Val | null = null;
  let next = 0;
  const shortcut = compositeShortcut(head, steps);
  if (shortcut) {
    val = valueOf(shortcut.type, scope.file);
    next = shortcut.next;
  } else if (head.kind === "ident") {
    const qualifies = steps[0]?.op === "select" || (steps.length === 0 && selected);
    val = await identVal(env, head.name, scope, depth + 1, qualifies);
  } else if (head.kind === "typeLit") {
    val = { kind: "type", type: { expr: head.text, file: scope.file } };
  } else if (head.kind === "funcLit") {
    val = valueOf(head.text, scope.file);
  } else if (head.kind === "paren") {
    val = await exprVal(env, head.text, scope, 0, depth + 1, false);
  } else {
    val = valueOf(head.type, scope.file);
  }
  for (let i = next; i < steps.length && val; i++) {
    val = await applyStep(env, val, steps[i], scope, i === steps.length - 1 ? index : 0, depth + 1);
  }
  for (let i = unary.length - 1; i >= 0 && val; i--) val = applyUnary(val, unary[i]);
  return val;
}

interface NamedType {
  dir: string;
  name: string;
}

/** The package directory and type name behind a type expression. */
async function namedType(env: Env, type: TypeRef): Promise<NamedType | null> {
  const base = goTypeBase(type.expr);
  if (!base) {
    // error is the one predeclared type with a method.
    if (type.expr.trim() !== "error") return null;
    const pkg = await importPkg(env, "builtin");
    return pkg ? { dir: pkg.dir, name: "error" } : null;
  }
  if (!base.pkg) return { dir: dirname(type.file), name: base.name };
  const pkg = await qualifierPkg(env, base.pkg, type.file);
  return pkg ? { dir: pkg.dir, name: base.name } : null;
}

async function typeDecl(env: Env, named: NamedType): Promise<Hit | null> {
  const local = named.dir === env.dir;
  if (local) {
    const decl = env.decls.find((item) => item.kind === "type" && item.name === named.name);
    if (decl) return textHit(env, decl);
  }
  const hits = await symbols(env, named.dir, named.name, { includeMethods: false, includeTests: local && env.tests });
  return preferPlatform(hits).find((hit) => hit.kind === "type" && hit.path !== env.req.path) ?? null;
}

/** Declared type of a named type ("map[string]Handler"); null for structs and interfaces. */
async function underlyingType(env: Env, type: TypeRef, depth: number): Promise<TypeRef | null> {
  if (depth > MAX_DEPTH) return null;
  const named = await namedType(env, type);
  const decl = named ? await typeDecl(env, named) : null;
  const declared = decl?.typeExpr?.trim();
  if (!decl || !declared || declared === "struct" || declared === "interface") return null;
  const target = { expr: declared.replace(/^=\s*/, ""), file: decl.path };
  return goTypeBase(target.expr) ? underlyingType(env, target, depth + 1) : target;
}

async function elemType(env: Env, type: TypeRef, role: "key" | "value" | "index", depth: number): Promise<TypeRef | null> {
  const direct = goElemType(type.expr, role);
  if (direct) return { expr: direct, file: type.file };
  const under = await underlyingType(env, type, depth + 1);
  const elem = under ? goElemType(under.expr, role) : null;
  return elem && under ? { expr: elem, file: under.file } : null;
}

async function funcTypeOf(env: Env, type: TypeRef, depth: number): Promise<TypeRef | null> {
  if (/^func\s*\(/.test(type.expr.trim())) return type;
  const under = await underlyingType(env, type, depth + 1);
  return under && /^func\s*\(/.test(under.expr.trim()) ? under : null;
}

// ---------------------------------------------------------------------------
// Members of named types
// ---------------------------------------------------------------------------

const MEMBER_KINDS = new Set(["method", "field", "interfaceMethod"]);
/** Embedded fields followed per type when looking for promoted members. */
const MAX_EMBEDDED = 8;

/** Drop hits excluded by build constraints when matching ones exist. */
function preferPlatform<T extends { platformMatch?: boolean }>(hits: T[]): T[] {
  return hits.some((hit) => hit.platformMatch === true) ? hits.filter((hit) => hit.platformMatch !== false) : hits;
}

async function memberHits(env: Env, type: TypeRef, name: string, depth: number): Promise<Hit[]> {
  const named = await namedType(env, type);
  return named ? membersOf(env, named, name, depth, true) : [];
}

/**
 * Methods, fields and interface methods called name on a named type. The
 * native owner query already includes members promoted through embedded
 * types of the same package; promote follows embedded types elsewhere.
 */
async function membersOf(env: Env, named: NamedType, name: string, depth: number, promote: boolean): Promise<Hit[]> {
  if (depth > MAX_DEPTH) return [];
  const local = named.dir === env.dir;
  if (local) {
    const own = env.decls.filter((decl) => decl.owner === named.name && decl.name === name && MEMBER_KINDS.has(decl.kind));
    if (own.length > 0) return own.map((decl) => textHit(env, decl));
  }
  const hits = (
    await symbols(env, named.dir, name, { includeMethods: true, owner: named.name, includeTests: local && env.tests })
  ).filter((hit) => !(local && hit.path === env.req.path));
  if (hits.length > 0 || !promote) return hits;
  return promotedMembers(env, named, name, depth + 1);
}

async function promotedMembers(env: Env, named: NamedType, name: string, depth: number): Promise<Hit[]> {
  if (depth > MAX_DEPTH) return [];
  const local = named.dir === env.dir;
  // Name "" with an owner lists embedded fields only (native convention).
  const [embedded, decl] = await Promise.all([
    symbols(env, named.dir, "", { includeMethods: true, owner: named.name, includeTests: local && env.tests }),
    typeDecl(env, named),
  ]);
  const declared = decl?.typeExpr?.trim() ?? "";
  if (decl && declared && declared !== "struct" && declared !== "interface") {
    // Aliases share everything; defined types still share the fields.
    const next = await namedType(env, { expr: declared.replace(/^=\s*/, ""), file: decl.path });
    return next ? membersOf(env, next, name, depth + 1, declared.startsWith("=")) : [];
  }
  const fromText = local
    ? env.decls.filter((item) => item.owner === named.name && item.embedded).map((item) => textHit(env, item))
    : [];
  const fields = [
    ...fromText,
    ...embedded.filter((hit) => hit.embedded && hit.typeExpr && !(local && hit.path === env.req.path)),
  ].slice(0, MAX_EMBEDDED);
  const found = await Promise.all(
    fields.map(async (field) => {
      const next = await namedType(env, { expr: field.typeExpr ?? "", file: field.path });
      // The native owner query already promoted same-package embedding, except
      // where it read the current file from disk (those hits are dropped).
      if (!next || (next.dir === named.dir && !local)) return [];
      return membersOf(env, next, name, depth + 1, false);
    }),
  );
  return found.flat();
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

interface Outcome {
  locations: GoLocation[];
  approximate: boolean;
}

type Mode = "definition" | "hover";

const NONE: Outcome = { locations: [], approximate: false };

function exact(locations: GoLocation[]): Outcome {
  return { locations, approximate: false };
}

function approximate(locations: GoLocation[]): Outcome {
  return locations.length > 0 ? { locations, approximate: true } : NONE;
}

function bindingKind(kind: GoBinding["kind"]): string {
  return kind === "short" || kind === "range" || kind === "typeSwitch" ? "var" : kind;
}

/** Type text as seen from the current file: other packages' names get their qualifier. */
function displayType(env: Env, type: TypeRef): string {
  const expr = collapse(type.expr);
  const dir = dirname(type.file);
  const base = goTypeBase(expr);
  const pkg = env.shared.dirNames.get(dir);
  if (dir === env.dir || !base || base.pkg || !pkg) return expr;
  return expr.replace(new RegExp("(^|[^\\w.])" + escapeRegex(base.name) + "\\b"), "$1" + pkg + "." + base.name);
}

async function bindingLocation(env: Env, binding: GoBinding, mode: Mode): Promise<GoLocation> {
  const kind = bindingKind(binding.kind);
  let type = binding.typeExpr ? collapse(binding.typeExpr) : "";
  if (!type && mode === "hover") {
    const inferred = await bindingType(env, binding, 0).catch(() => null);
    if (inferred) type = displayType(env, inferred);
  }
  let signature = kind + " " + binding.name + (type ? " " + type : "");
  if (kind === "const" && !type && binding.initExpr) signature += " = " + clip(collapse(binding.initExpr), 80);
  return textLocation(env, binding.offset, binding.name, kind, signature);
}

function packageSignature(name: string, importPath: string): string {
  return "package " + name + (importPath === name ? "" : ' // import "' + importPath + '"');
}

/** The import spec that binds a package name in the current file. */
async function importNameLocation(env: Env, spec: GoImportSpec, name: string, mode: Mode): Promise<GoLocation> {
  const offset = spec.aliasFrom ?? spec.from + 1;
  const location = textLocation(env, offset, name, "import", packageSignature(name, spec.path));
  if (mode === "hover") {
    const pkg = await importPkg(env, spec.path);
    const entry = pkg ? await packageEntry(env, pkg.dir) : null;
    if (entry?.doc) location.doc = entry.doc;
  }
  return location;
}

/** The package clause that best represents an imported package. */
async function packageLocation(env: Env, spec: GoImportSpec): Promise<GoLocation | null> {
  const pkg = await importPkg(env, spec.path);
  const entry = pkg ? await packageEntry(env, pkg.dir) : null;
  if (!pkg || !entry) return null;
  const name = entry.packageName ?? pkg.name ?? guessGoPackageName(spec.path);
  const external = isExternal(env, entry.path, pkg.external);
  const location: GoLocation = {
    path: entry.path,
    line: entry.line,
    column: 9,
    external,
    kind: "package",
    name,
    signature: packageSignature(name, spec.path),
    detail: external ? spec.path + " · " + basename(entry.path) + ":" + entry.line : detail(env, entry.path, entry.line, false),
  };
  if (entry.doc) location.doc = entry.doc;
  return location;
}

async function builtinHits(env: Env, name: string): Promise<Hit[]> {
  const pkg = await importPkg(env, "builtin");
  return pkg ? symbols(env, pkg.dir, name, { includeMethods: false }) : [];
}

async function compositeFields(env: Env, cursor: GoCursor): Promise<Hit[]> {
  let type = collapse(cursor.compositeType ?? "").replace(/^&/, "");
  // Elided element literals: []T{{Name: v}}, map[K]T{k: {Name: v}}.
  if (/^(?:\[|map\[)/.test(type)) type = goElemType(type, "value") ?? type;
  if (!type) return [];
  const hits = await memberHits(env, { expr: type, file: env.req.path }, cursor.name, 0);
  return hits.filter((hit) => hit.kind === "field");
}

async function resolveBare(env: Env, cursor: GoCursor, mode: Mode): Promise<Outcome> {
  const name = cursor.name;
  const here = env.decls.find((decl) => decl.offset === cursor.from && decl.name === name);
  if (here) return exact([hitLocation(env, textHit(env, here), name)]);
  // A key in a keyed struct literal names a field even when a local variable
  // has the same name (Options{name: name}); map literal keys fall through.
  if (cursor.compositeType) {
    const fields = await compositeFields(env, cursor);
    if (fields.length > 0) return exact(fields.map((hit) => hitLocation(env, hit, name)));
  }
  const binding = findGoBinding(env.req.text, name, cursor.from);
  if (binding) {
    // Prefer the richer package-level scan when both describe one declaration.
    const decl = env.decls.find((item) => item.offset === binding.offset && item.name === name);
    return exact([decl ? hitLocation(env, textHit(env, decl), name) : await bindingLocation(env, binding, mode)]);
  }
  // A field of a local struct type or a func type parameter declares itself.
  if (cursor.isDeclarationSite && enclosingGoFunc(env.req.text, cursor.from)) {
    return exact([textLocation(env, cursor.from, name, "field", "field " + name)]);
  }
  const spec = importByName(env, name);
  if (spec) return exact([await importNameLocation(env, spec, name, mode)]);
  const top = topLevelText(env, name);
  if (top.length > 0) return exact(top.map((decl) => hitLocation(env, textHit(env, decl), name)));
  const qualifies = /^\s*\./.test(env.req.text.slice(cursor.to, cursor.to + 16));
  const dotImports = env.imports.filter((item) => item.alias === ".");
  const [same, builtin, dotted] = await Promise.all([
    symbols(env, env.dir, name, { includeMethods: false, includeTests: env.tests }),
    PREDECLARED.has(name) ? builtinHits(env, name) : Promise.resolve([] as Hit[]),
    Promise.all(
      dotImports.map(async (item) => {
        const pkg = await importPkg(env, item.path);
        return pkg ? symbols(env, pkg.dir, name, { includeMethods: false }) : [];
      }),
    ),
  ]);
  // The editor text wins over the saved copy of the current file.
  const local = same.filter((hit) => hit.path !== env.req.path);
  if (local.length > 0) return exact(local.map((hit) => hitLocation(env, hit, name)));
  // A package name that is not the import path's last element (go-redis/v9 is redis).
  const imported = qualifies ? await currentImport(env, name) : null;
  if (imported) return exact([await importNameLocation(env, imported.spec, name, mode)]);
  const fromDots = dotted.flat();
  if (fromDots.length > 0) return exact(fromDots.map((hit) => hitLocation(env, hit, name)));
  if (builtin.length > 0) return exact(builtin.map((hit) => hitLocation(env, hit, name, "builtin", true)));
  return searchFallback(env, name, false, mode);
}

async function resolveSelector(env: Env, cursor: GoCursor, mode: Mode): Promise<Outcome> {
  const name = cursor.name;
  const source = cursor.complexQualifier && cursor.qualifierExpr ? cursor.qualifierExpr : cursor.qualifier.join(".");
  const scope: Scope = { file: env.req.path, offset: cursor.from };
  const target = source ? await exprVal(env, source, scope, 0, 0, true).catch(() => null) : null;
  if (target?.kind === "pkg") {
    const { pkg } = target;
    const hits = await symbols(env, pkg.dir, name, { includeMethods: false });
    if (hits.length > 0) return exact(hits.map((hit) => hitLocation(env, hit, name, undefined, pkg.external)));
    const methods = await symbols(env, pkg.dir, name, { includeMethods: true });
    if (methods.length > 0) return approximate(methods.map((hit) => hitLocation(env, hit, name, undefined, pkg.external)));
    return searchFallback(env, name, false, mode);
  }
  if (target?.kind === "value" || target?.kind === "type") {
    const named = await namedType(env, target.type);
    if (named) {
      const members = await membersOf(env, named, name, 0, true);
      if (members.length > 0) return exact(members.map((hit) => hitLocation(env, hit, name)));
      // A known type without that member (generated code, other build tags):
      // same-name methods of its package are the next best guess.
      const near = (await symbols(env, named.dir, name, { includeMethods: true })).filter((hit) =>
        MEMBER_KINDS.has(hit.kind),
      );
      if (near.length > 0) return approximate(near.map((hit) => hitLocation(env, hit, name)));
    }
  }
  const head = cursor.qualifier[0];
  if (!target && !cursor.complexQualifier && cursor.qualifier.length === 1 && head && importByName(env, head)) {
    // An import the native side cannot resolve (module not downloaded).
    if (!findGoBinding(env.req.text, head, cursor.from)) return searchFallback(env, name, false, mode);
  }
  return memberFallback(env, name, mode);
}

/** Type unknown: same-name members of the current package, then the workspace. */
async function memberFallback(env: Env, name: string, mode: Mode): Promise<Outcome> {
  const own = env.decls
    .filter((decl) => decl.name === name && MEMBER_KINDS.has(decl.kind))
    .map((decl) => textHit(env, decl));
  const disk = (await symbols(env, env.dir, name, { includeMethods: true, includeTests: env.tests })).filter(
    (hit) => hit.path !== env.req.path && MEMBER_KINDS.has(hit.kind),
  );
  const hits = [...own, ...disk];
  if (hits.length > 0) return approximate(hits.map((hit) => hitLocation(env, hit, name)));
  return searchFallback(env, name, true, mode);
}

/**
 * Line patterns for the workspace search fallback. Members: methods, struct
 * fields and interface methods; otherwise package-level declarations,
 * including specs inside grouped const/var/type blocks.
 */
function declPattern(name: string, member: boolean): string {
  const n = escapeRegex(name);
  if (member) {
    return (
      "^func\\s*\\([^)]*\\)\\s*" + n + "\\b" +
      "|^\\s+" + n + "(?:\\s*,\\s*\\w+)*\\s+[*\\[\\]\\w]" +
      "|^\\s+" + n + "\\([^)]*\\)\\s*[\\w(*\\[]"
    );
  }
  return (
    "^(?:func|type|var|const)\\s+" + n + "\\b" +
    "|^\\s+" + n + "\\s+(?:struct|interface)\\b" +
    "|^\\s+" + n + "(?:\\s*,\\s*\\w+)*(?:\\s+[\\w.*\\[\\]]+)?\\s*=[^=]"
  );
}

function rowKind(preview: string, member: boolean): string {
  const text = preview.replace(/^…/, "").trim();
  if (/^func\s*\(/.test(text)) return "method";
  const keyword = /^(func|type|var|const)\b/.exec(text)?.[1];
  if (keyword) return keyword;
  if (member) return /^[A-Za-z_]\w*\s*\(/.test(text) ? "interfaceMethod" : "field";
  return /^[A-Za-z_]\w*\s+(?:struct|interface)\b/.test(text) ? "type" : "var";
}

async function searchFallback(env: Env, name: string, member: boolean, mode: Mode): Promise<Outcome> {
  // A hover is not an explicit request: never scan the whole workspace for it.
  if (mode === "hover") return NONE;
  const rows = await searchRows(env, declPattern(name, member));
  const word = new RegExp("\\b" + escapeRegex(name) + "\\b");
  return approximate(
    rows.map((row) => {
      // Previews are trimmed: declarations start at column 1, members sit
      // one gofmt tab in. The viewer re-checks the word on that line.
      const at = row.preview.startsWith("…") ? -1 : row.preview.search(word);
      const indented = !/^(?:func|type|var|const)\b/.test(row.preview);
      const external = isExternal(env, row.path, false);
      return {
        path: row.path,
        line: row.line,
        column: at < 0 ? row.column : at + (indented ? 2 : 1),
        external,
        kind: rowKind(row.preview, member),
        name,
        signature: collapse(row.preview),
        detail: external ? detail(env, row.path, row.line, true) : row.relPath + ":" + row.line,
      };
    }),
  );
}

const CALLABLE_KINDS = new Set(["func", "method", "interfaceMethod", "builtin"]);

/** Platform filter, path+line dedupe, non-test files first, then the cap. */
function rank(outcome: Outcome, preferCallable: boolean): Outcome {
  const seen = new Set<string>();
  const unique = preferPlatform(outcome.locations).filter((location) => {
    const key = location.path + ":" + location.line;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const score = (location: GoLocation) =>
    (isTestPath(location.path) ? 2 : 0) +
    (outcome.approximate && CALLABLE_KINDS.has(location.kind) !== preferCallable ? 1 : 0);
  const ordered = unique
    .map((location, index) => ({ location, index }))
    .sort((a, b) => score(a.location) - score(b.location) || a.index - b.index)
    .map((item) => item.location);
  return { locations: ordered.slice(0, MAX_LOCATIONS), approximate: outcome.approximate };
}

async function run(shared: Shared, req: GoNavRequest, mode: Mode): Promise<Outcome> {
  const cursor = goCursorAt(req.text, req.offset);
  if (!cursor) return NONE;
  const env = createEnv(shared, req);
  if (cursor.importSpec) {
    const location = await packageLocation(env, cursor.importSpec);
    return location ? exact([location]) : NONE;
  }
  if (cursor.inCommentOrString || KEYWORDS.has(cursor.name)) return NONE;
  const lineEnd = env.req.text.indexOf("\n", cursor.to);
  const lineText = env.blank.slice(env.starts[cursor.line - 1] ?? 0, lineEnd < 0 ? undefined : lineEnd);
  // The package clause names this package; there is nothing to jump to.
  if (/^\s*package\s+[A-Za-z_]\w*\s*$/.test(lineText)) return NONE;
  const bare = cursor.qualifier.length === 0 && !cursor.complexQualifier;
  const outcome = bare ? await resolveBare(env, cursor, mode) : await resolveSelector(env, cursor, mode);
  return rank(outcome, cursor.isCall);
}

/**
 * Definition and hover for Go without a language server. Native lookups are
 * cached for ttlMs (30 s) per import directory, file qualifier and symbol
 * query, so repeated hovers over one document stay cheap.
 */
export function createGoResolver(deps: GoNavDeps, options: GoResolverOptions = {}): GoResolver {
  const ttl = options.ttlMs ?? 30_000;
  const max = options.maxEntries ?? 400;
  const now = options.now ?? (() => Date.now());
  const shared: Shared = {
    deps,
    // Read on every use: the workspace can gain or lose roots.
    get roots() {
      return deps.workspaceRoots ?? [];
    },
    imports: createMemo(ttl, max, now),
    qualifiers: createMemo(ttl, max, now),
    symbols: createMemo(ttl, max, now),
    entries: createMemo(ttl, max, now),
    searches: createMemo(ttl, max, now),
    dirLabels: new Map(),
    dirNames: new Map(),
    scan: null,
  };
  return {
    async definition(request) {
      try {
        const outcome = await run(shared, request, "definition");
        if (outcome.locations.length === 0) return { kind: "none" };
        return { kind: "locations", locations: outcome.locations, approximate: outcome.approximate };
      } catch {
        return { kind: "none" };
      }
    },
    async hover(request) {
      try {
        const outcome = await run(shared, request, "hover");
        const best = outcome.locations[0];
        if (!best) return null;
        const info: GoHoverInfo = {
          name: best.name,
          kind: best.kind,
          signature: best.signature ?? best.kind + " " + best.name,
          location: best,
        };
        if (best.doc) info.doc = best.doc;
        if (outcome.approximate) info.approximate = true;
        return info;
      } catch {
        return null;
      }
    },
  };
}
