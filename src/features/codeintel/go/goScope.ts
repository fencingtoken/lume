/**
 * Go lexical and scope analysis for cursor-based navigation.
 *
 * Lume runs no Go language server, so go-to-definition and hover need a cheap
 * structural reading of the open file: the identifier under the cursor, the
 * selector chain that qualifies it, and the local binding (parameter, :=,
 * range variable, type switch variable, ...) it refers to. Package-level
 * names are resolved elsewhere (the Rust package index).
 *
 * A tokenizer (comments and literal contents blanked, automatic semicolons
 * inserted) feeds a statement scanner that recovers blocks, headers and
 * declarations without building an AST. It tolerates partial input, never
 * throws, and memoizes the analysis per text.
 *
 * Self-contained on purpose (no runtime imports) so plain Node can test it.
 */

export interface GoImportSpec {
  /** Explicit alias, including "_" and "." when present. */
  alias?: string;
  path: string;
  /** 1-based line of the path literal. */
  line: number;
  /** Offsets of the path literal, quotes included. */
  from: number;
  to: number;
  aliasFrom?: number;
  aliasTo?: number;
}

export interface GoCursor {
  name: string;
  from: number;
  to: number;
  /** 1-based line and column of `from`. */
  line: number;
  column: number;
  /** Selector chain to the left: a.b.Name -> ["a", "b"]; [] for bare names. */
  qualifier: string[];
  /** The chain contains a call, index, slice, assertion or parenthesized part. */
  complexQualifier: boolean;
  /** Receiver expression text when `complexQualifier` is set. */
  qualifierExpr?: string;
  /** Set when the cursor is inside an import path literal or on its alias. */
  importSpec?: GoImportSpec;
  /** In a comment or a string literal other than an import path. */
  inCommentOrString: boolean;
  /** Followed (after optional type arguments) by "(". */
  isCall: boolean;
  /** Literal type of the keyed composite literal whose key is the cursor. */
  compositeType?: string;
  /** The identifier is declared at this position. */
  isDeclarationSite: boolean;
}

export type GoBindingKind =
  | "param"
  | "result"
  | "receiver"
  | "var"
  | "const"
  | "short"
  | "range"
  | "typeSwitch"
  | "type"
  | "func"
  | "label";

export interface GoBinding {
  name: string;
  kind: GoBindingKind;
  /** Offset and 1-based position of the declaring identifier. */
  offset: number;
  line: number;
  column: number;
  /** Declared or obvious type. */
  typeExpr?: string;
  /** Initializer (or range operand) text, single line, at most 200 chars. */
  initExpr?: string;
  /** Left-hand side position in a multi-value assignment. */
  initIndex?: number;
  rangeRole?: "key" | "value";
}

export interface GoFuncContext {
  /** Function name; for a package-level func literal the variable it initializes. */
  name: string;
  /** 1-based line of the func keyword. */
  line: number;
  /** Offset of the body "{" and the offset just after its "}". */
  bodyFrom: number;
  bodyTo: number;
  receiver?: { name?: string; typeExpr: string; baseType: string };
}

export interface GoTypeRef {
  pkg?: string;
  name: string;
  pointer: boolean;
}

// ---------------------------------------------------------------------------
// Lexer: tokens, automatic semicolons and the blanked source
// ---------------------------------------------------------------------------

type TokenKind = "id" | "kw" | "op" | "str" | "num" | "semi";

interface Token {
  kind: TokenKind;
  /** Source text; the opening quote for literals; "\n" for an inserted semicolon. */
  text: string;
  from: number;
  to: number;
}

const KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
  "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select",
  "struct", "switch", "type", "var",
]);

// Longest first, so that a prefix never shadows a longer operator.
const OPERATORS = [
  "<<=", ">>=", "&^=", "...", "&&", "||", "<-", "++", "--", "==", "!=", "<=", ">=", ":=", "+=",
  "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "&^",
];

function identStart(code: number, ch: string): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || (code > 127 && /\p{L}/u.test(ch));
}

function identPart(code: number, ch: string): boolean {
  return identStart(code, ch) || (code >= 48 && code <= 57) || (code > 127 && /\p{Nd}/u.test(ch));
}

/** The Go rule for automatic semicolons at the end of a line. */
function endsStatement(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.kind === "id" || token.kind === "str" || token.kind === "num") return true;
  if (token.kind === "kw") {
    return token.text === "break" || token.text === "continue" || token.text === "fallthrough" || token.text === "return";
  }
  return token.kind === "op" && ["++", "--", ")", "]", "}"].includes(token.text);
}

function lex(text: string): { tokens: Token[]; blank: string } {
  const tokens: Token[] = [];
  const parts: string[] = [];
  let copied = 0;
  const blankRange = (from: number, to: number) => {
    if (to <= from) return;
    parts.push(text.slice(copied, from), text.slice(from, to).replace(/[^\n]/g, " "));
    copied = to;
  };
  const semicolon = (at: number) => {
    if (endsStatement(tokens[tokens.length - 1])) tokens.push({ kind: "semi", text: "\n", from: at, to: at });
  };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (ch === "\n") {
      semicolon(i);
      i++;
    } else if (code === 32 || code === 9 || code === 13 || code === 12 || code === 0xfeff) {
      i++;
    } else if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      blankRange(i, end < 0 ? n : end);
      i = end < 0 ? n : end;
    } else if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? n : close + 2;
      blankRange(i, end);
      // A general comment spanning lines acts like a newline.
      if (text.slice(i, end).includes("\n")) semicolon(i);
      i = end;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < n && text[j] !== ch && (ch === "`" || text[j] !== "\n")) j += ch !== "`" && text[j] === "\\" ? 2 : 1;
      j = Math.min(j, n);
      const closed = j < n && text[j] === ch;
      blankRange(i + 1, j);
      tokens.push({ kind: "str", text: ch, from: i, to: closed ? j + 1 : j });
      i = closed ? j + 1 : j;
    } else if (identStart(code, ch)) {
      let j = i + 1;
      while (j < n && identPart(text.charCodeAt(j), text[j])) j++;
      const word = text.slice(i, j);
      tokens.push({ kind: KEYWORDS.has(word) ? "kw" : "id", text: word, from: i, to: j });
      i = j;
    } else if ((code >= 48 && code <= 57) || (ch === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      let j = i + 1;
      const hex = /^0[xX]/.test(text.slice(i, i + 2));
      while (j < n) {
        const c = text[j];
        const exponentSign = (c === "+" || c === "-") && (hex ? /[pP]/ : /[eE]/).test(text[j - 1]);
        if (!/[0-9A-Za-z_.]/.test(c) && !exponentSign) break;
        j++;
      }
      tokens.push({ kind: "num", text: text.slice(i, j), from: i, to: j });
      i = j;
    } else {
      const op = OPERATORS.find((candidate) => text.startsWith(candidate, i)) ?? ch;
      tokens.push({ kind: "op", text: op, from: i, to: i + op.length });
      i += op.length;
    }
  }
  semicolon(n);
  parts.push(text.slice(copied));
  return { tokens, blank: parts.join("") };
}

// ---------------------------------------------------------------------------
// Per-text analysis cache
// ---------------------------------------------------------------------------

interface Analysis {
  text: string;
  tokens: Token[];
  blank: string;
  /** Partner index of every bracket token, -1 when unbalanced. */
  pair: Int32Array;
  starts: number[];
  imports?: GoImportSpec[];
  scopes?: ScopeTree;
}

const MAX_CACHED = 4;
const analyses: Analysis[] = [];

function pairBrackets(tokens: Token[]): Int32Array {
  const pair = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  const opener: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  tokens.forEach((token, index) => {
    if (token.kind !== "op") return;
    if (token.text === "(" || token.text === "[" || token.text === "{") stack.push(index);
    else if (opener[token.text]) {
      // Tolerate partial input: unwind to the nearest matching opener.
      const at = stack.map((open) => tokens[open].text).lastIndexOf(opener[token.text]);
      if (at < 0) return;
      const open = stack[at];
      stack.length = at;
      pair[open] = index;
      pair[index] = open;
    }
  });
  return pair;
}

function analysisOf(text: string): Analysis {
  const index = analyses.findIndex((item) => item.text === text);
  if (index >= 0) {
    const hit = analyses[index];
    analyses.splice(index, 1);
    analyses.unshift(hit);
    return hit;
  }
  const { tokens, blank } = lex(text);
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const analysis: Analysis = { text, tokens, blank, pair: pairBrackets(tokens), starts };
  analyses.unshift(analysis);
  if (analyses.length > MAX_CACHED) analyses.pop();
  return analysis;
}

/** 1-based line and UTF-16 column of an offset. */
function positionOf(analysis: Analysis, offset: number): { line: number; column: number } {
  const { starts } = analysis;
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - starts[low] + 1 };
}

/** Same length and newlines; comments and literal contents become spaces. */
export function blankGoSource(text: string): string {
  return typeof text === "string" ? analysisOf(text).blank : "";
}


// ---------------------------------------------------------------------------
// Scopes: a statement scanner that records local declarations per block
// ---------------------------------------------------------------------------

interface Entry {
  binding: GoBinding;
  /** Go scopes start after the declaring statement (types at the identifier). */
  visibleFrom: number;
  /** End offset of the declaring identifier. */
  nameTo: number;
}

interface ScopeNode {
  from: number;
  to: number;
  parent: ScopeNode | null;
  children: ScopeNode[];
  entries: Entry[];
  /** Function blocks own labels. */
  func: boolean;
}

interface ScopeTree {
  /** Function scopes of top-level funcs and package-level func literals. */
  roots: ScopeNode[];
  funcs: { context: GoFuncContext; from: number }[];
  /** Offsets of declaring identifiers, local and package level. */
  declared: Set<number>;
  /** Declaring identifiers that are not variables: fields, func type parameters. */
  members: Set<number>;
  /** Token indexes of "{" that open blocks rather than composite literals. */
  blocks: Set<number>;
}

interface Parser {
  a: Analysis;
  tokens: Token[];
  pair: Int32Array;
  tree: ScopeTree;
}

const MAX_EXPR_CHARS = 200;

function isSemi(token: Token | undefined): boolean {
  return token !== undefined && (token.kind === "semi" || (token.kind === "op" && token.text === ";"));
}

function isOpener(token: Token | undefined): boolean {
  return token !== undefined && token.kind === "op" && (token.text === "(" || token.text === "[" || token.text === "{");
}

/** Index after the bracket group opened at index (or the token count). */
function after(p: Parser, index: number): number {
  const close = p.pair[index];
  return close < 0 ? p.tokens.length : close + 1;
}

/** Source of tokens [from, to) on one line, comments dropped, at most 200 chars. */
function textOf(p: Parser, from: number, to: number): string {
  let out = "";
  for (let i = from; i < to && i < p.tokens.length; i++) {
    const token = p.tokens[i];
    if (token.kind === "semi") continue;
    const gap = i > from && token.from > p.tokens[i - 1].to;
    out += (gap ? " " : "") + p.a.text.slice(token.from, token.to).replace(/\s+/g, " ");
    if (out.length > MAX_EXPR_CHARS) return out.slice(0, MAX_EXPR_CHARS);
  }
  return out;
}

/** First statement separator at depth 0 in [from, end), or end. */
function statementEnd(p: Parser, from: number, end: number): number {
  for (let i = from; i < end; i++) {
    if (isSemi(p.tokens[i])) return i;
    if (isOpener(p.tokens[i])) i = after(p, i) - 1;
  }
  return end;
}

/** Comma-separated parts of [from, to) at depth 0, as token ranges. */
function splitList(p: Parser, from: number, to: number): [number, number][] {
  const parts: [number, number][] = [];
  let start = from;
  for (let i = from; i < to; i++) {
    if (isOpener(p.tokens[i])) i = after(p, i) - 1;
    else if (p.tokens[i].text === "," && p.tokens[i].kind === "op") {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  if (start < to) parts.push([start, to]);
  return parts.filter(([s, e]) => e > s);
}

/** "a, b, c" as identifier tokens, or null when [from, to) is anything else. */
function identList(p: Parser, from: number, to: number): Token[] | null {
  const names: Token[] = [];
  for (let i = from; i < to; i += 2) {
    if (p.tokens[i]?.kind !== "id") return null;
    names.push(p.tokens[i]);
    if (i + 1 < to && p.tokens[i + 1].text !== ",") return null;
  }
  return names.length > 0 ? names : null;
}

function startsType(token: Token | undefined): boolean {
  if (!token) return false;
  return token.kind === "id" || ["*", "[", "map", "chan", "func", "struct", "interface", "<-", "("].includes(token.text);
}

/** Index after the type expression starting at index. */
function skipType(p: Parser, index: number): number {
  const { tokens } = p;
  let i = index;
  for (let guard = 0; guard < 64 && i < tokens.length; guard++) {
    const token = tokens[i];
    if (token.text === "*" || token.text === "<-" || token.text === "...") i++;
    else if (token.text === "chan") i += tokens[i + 1]?.text === "<-" ? 2 : 1;
    else if (token.text === "[") i = after(p, i);
    else if (token.text === "map") i = tokens[i + 1]?.text === "[" ? after(p, i + 1) : i + 1;
    else if (token.text === "(") return after(p, i);
    else if (token.text === "struct" || token.text === "interface") {
      return tokens[i + 1]?.text === "{" ? after(p, i + 1) : i + 1;
    } else if (token.text === "func") {
      i = tokens[i + 1]?.text === "(" ? after(p, i + 1) : i + 1;
      if (tokens[i]?.text === "(") return after(p, i);
      if (!startsType(tokens[i])) return i;
    } else if (token.kind === "id") {
      i++;
      if (tokens[i]?.text === "." && tokens[i + 1]?.kind === "id") i += 2;
      if (tokens[i]?.text === "[" && tokens[i].from === tokens[i - 1].to) i = after(p, i);
      return i;
    } else return i;
  }
  return i;
}

/** "func(" starts a literal only where an expression may start. */
function literalContext(previous: Token | undefined): boolean {
  if (!previous || previous.kind === "semi") return true;
  if (previous.kind === "op") return !["]", ")", "*", "..."].includes(previous.text);
  return previous.kind === "kw" && ["return", "go", "defer", "case", "else"].includes(previous.text);
}

/** Index after a func literal or func type starting at the func keyword. */
function funcLitEnd(p: Parser, index: number): number {
  const { tokens } = p;
  let i = tokens[index + 1]?.text === "(" ? after(p, index + 1) : index + 1;
  if (tokens[i]?.text === "(") i = after(p, i);
  else if (startsType(tokens[i]) && tokens[i].text !== "(") i = skipType(p, i);
  return tokens[i]?.text === "{" ? after(p, i) : i;
}

function newScope(parent: ScopeNode | null, from: number, to: number, func: boolean): ScopeNode {
  const node: ScopeNode = { from, to, parent, children: [], entries: [], func };
  parent?.children.push(node);
  return node;
}

function addEntry(p: Parser, scope: ScopeNode, name: Token, kind: GoBindingKind, visibleFrom: number, extra: Partial<GoBinding>): void {
  if (name.text === "_") return;
  const { line, column } = positionOf(p.a, name.from);
  const binding: GoBinding = { name: name.text, kind, offset: name.from, line, column };
  for (const key of ["typeExpr", "initExpr", "initIndex", "rangeRole"] as const) {
    if (extra[key] !== undefined && extra[key] !== "") Object.assign(binding, { [key]: extra[key] });
  }
  scope.entries.push({ binding, visibleFrom, nameTo: name.to });
  p.tree.declared.add(name.from);
}

/** Index of the depth-0 token with this text in [from, to), or -1. */
function findTop(p: Parser, from: number, to: number, text: string): number {
  for (let i = from; i < to; i++) {
    const token = p.tokens[i];
    if (token.text === text && (token.kind === "op" || token.kind === "kw")) return i;
    if (isOpener(token)) i = after(p, i) - 1;
  }
  return -1;
}

/** Func literals (closures) inside an expression get their own scopes. */
function scanExpr(p: Parser, scope: ScopeNode | null, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const token = p.tokens[i];
    if (token.kind === "kw" && token.text === "func" && p.tokens[i + 1]?.text === "(" && literalContext(p.tokens[i - 1])) {
      i = parseFunc(p, scope, i, false) - 1;
    }
  }
}

function declareParams(p: Parser, scope: ScopeNode, open: number, kind: GoBindingKind, visibleFrom: number): void {
  const close = after(p, open);
  const groups = splitList(p, open + 1, close - 1);
  // "x []T" names x; "List[T]" (no space before "[") is an unnamed generic type.
  const named = ([s, e]: [number, number]) => {
    const first = p.tokens[s];
    const second = p.tokens[s + 1];
    if (e - s < 2 || first.kind !== "id" || second.text === ".") return false;
    return !(second.text === "[" && second.from === first.to);
  };
  // Either every parameter is named or none is; "a, b int" shares the type.
  if (!groups.some(named)) return;
  let type = "";
  const names: { token: Token; type: string }[] = [];
  for (let g = groups.length - 1; g >= 0; g--) {
    const [s, e] = groups[g];
    if (named(groups[g])) type = textOf(p, s + 1, e);
    names.unshift({ token: p.tokens[s], type });
  }
  for (const { token, type: typeExpr } of names) {
    if (token.kind === "id") addEntry(p, scope, token, kind, visibleFrom, { typeExpr });
  }
}

/**
 * Parse a func declaration (declared) or literal at its func keyword and
 * return the index after it. Receiver, type parameters, parameters and named
 * results live in the function scope; top-level functions are recorded for
 * enclosingGoFunc under contextName (the variable name for a package-level
 * func literal).
 */
function parseFunc(p: Parser, parent: ScopeNode | null, index: number, declared: boolean, contextName?: string): number {
  const { tokens } = p;
  let i = index + 1;
  let receiver = -1;
  let typeParams = -1;
  let name: Token | null = null;
  if (declared && tokens[i]?.text === "(") {
    receiver = i;
    i = after(p, i);
  }
  if (declared && tokens[i]?.kind === "id") name = tokens[i++];
  if (declared && tokens[i]?.text === "[") {
    typeParams = i;
    i = after(p, i);
  }
  if (tokens[i]?.text !== "(") return Math.max(i, index + 1);
  const params = i;
  i = after(p, i);
  let results = -1;
  if (tokens[i]?.text === "(") {
    results = i;
    i = after(p, i);
  } else if (startsType(tokens[i])) {
    i = skipType(p, i);
  }
  const body = tokens[i]?.text === "{" ? i : -1;
  const end = body >= 0 ? after(p, body) : i;
  // Without a body this was a func type ("var f func(int) error").
  if (body < 0 && !declared) return end;
  const last = tokens[Math.min(end, tokens.length) - 1];
  const scope = newScope(parent, tokens[index].from, last.to, true);
  if (parent === null) p.tree.roots.push(scope);
  const visible = body >= 0 ? tokens[body].from : last.to;
  if (typeParams >= 0) declareParams(p, scope, typeParams, "type", tokens[index].from);
  if (receiver >= 0) {
    declareParams(p, scope, receiver, "receiver", visible);
    // func (l *List[K, V]) declares K and V for the whole method.
    const open = findTop(p, receiver + 1, after(p, receiver) - 1, "[");
    const args = open >= 0 ? identList(p, open + 1, after(p, open) - 1) : null;
    for (const arg of args ?? []) addEntry(p, scope, arg, "type", tokens[index].from, {});
  }
  declareParams(p, scope, params, "param", visible);
  if (results >= 0) declareParams(p, scope, results, "result", visible);
  if (name) p.tree.declared.add(name.from);
  if (parent === null && body >= 0) {
    const recv = receiver >= 0 ? splitList(p, receiver + 1, after(p, receiver) - 1)[0] : undefined;
    const context: GoFuncContext = {
      name: name?.text ?? contextName ?? "",
      line: positionOf(p.a, tokens[index].from).line,
      bodyFrom: tokens[body].from,
      bodyTo: last.to,
    };
    if (recv) {
      const named = recv[1] - recv[0] >= 2 && tokens[recv[0]].kind === "id" && tokens[recv[0] + 1].text !== ".";
      const typeExpr = textOf(p, named ? recv[0] + 1 : recv[0], recv[1]);
      const baseType = /([\p{L}_][\p{L}\p{Nd}_]*)\s*(?:\[[^\]]*\])?\s*$/u.exec(typeExpr)?.[1] ?? typeExpr;
      context.receiver = named ? { name: tokens[recv[0]].text, typeExpr, baseType } : { typeExpr, baseType };
    }
    p.tree.funcs.push({ context, from: tokens[index].from });
  }
  if (body >= 0) {
    p.tree.blocks.add(body);
    parseStatements(p, scope, body + 1, end - 1);
  }
  return end;
}

function funcScope(scope: ScopeNode): ScopeNode {
  let node = scope;
  while (!node.func && node.parent) node = node.parent;
  return node;
}

function parseStatements(p: Parser, scope: ScopeNode, from: number, end: number): void {
  let i = from;
  while (i < end) {
    if (isSemi(p.tokens[i])) i++;
    else i = Math.max(parseStatement(p, scope, i, end), i + 1);
  }
}

/** Parse the block opened at index as a child scope; returns the index after it. */
function parseBlock(p: Parser, scope: ScopeNode, index: number): number {
  const close = after(p, index);
  p.tree.blocks.add(index);
  const last = p.tokens[Math.min(close, p.tokens.length) - 1];
  const block = newScope(scope, p.tokens[index].from, last.to, false);
  parseStatements(p, block, index + 1, close - 1);
  return close;
}

function parseStatement(p: Parser, scope: ScopeNode, i: number, end: number): number {
  const { tokens } = p;
  const token = tokens[i];
  // "outer:" labels a statement; labels belong to the whole function.
  if (token.kind === "id" && tokens[i + 1]?.kind === "op" && tokens[i + 1].text === ":") {
    const owner = funcScope(scope);
    addEntry(p, owner, token, "label", owner.from, {});
    return i + 2;
  }
  if (token.kind === "op" && token.text === "{") return parseBlock(p, scope, i);
  if (token.kind === "kw") {
    switch (token.text) {
      case "var":
      case "const":
        return parseValueDecl(p, scope, i, end, token.text);
      case "type":
        return parseTypeDecl(p, scope, i, end);
      case "if":
        return parseIf(p, scope, i, end);
      case "for":
        return parseFor(p, scope, i, end);
      case "switch":
        return parseSwitch(p, scope, i, end);
      case "select":
        return parseSelect(p, scope, i, end);
    }
  }
  const stop = statementEnd(p, i, end);
  parseSimple(p, scope, i, stop, tokens[stop]?.from ?? tokens[stop - 1].to);
  return stop + 1;
}

/** Expression, assignment or short variable declaration in [from, to). */
function parseSimple(p: Parser, scope: ScopeNode, from: number, to: number, visibleFrom: number): void {
  const define = findTop(p, from, to, ":=");
  const names = define >= 0 ? identList(p, from, define) : null;
  if (names) {
    const values = splitList(p, define + 1, to);
    names.forEach((name, index) => {
      // Names already declared in this block are assigned, not redeclared.
      if (scope.entries.some((entry) => entry.binding.name === name.text && entry.binding.kind !== "label")) return;
      const own = values.length === names.length ? values[index] : null;
      const [s, e] = own ?? [define + 1, to];
      addEntry(p, scope, name, "short", visibleFrom, {
        initExpr: textOf(p, s, e),
        initIndex: own || names.length === 1 ? undefined : index,
      });
    });
  }
  scanExpr(p, scope, define >= 0 ? define + 1 : from, to);
}

/** The "{" opening the body of an if/for/switch header, or -1. */
function headerBody(p: Parser, from: number, end: number): number {
  const { tokens } = p;
  for (let i = from; i < end; i++) {
    const token = tokens[i];
    if (token.kind === "semi") return -1;
    if (token.kind === "kw" && token.text === "func" && literalContext(tokens[i - 1])) {
      i = funcLitEnd(p, i) - 1;
    } else if (token.kind === "op" && token.text === "{") {
      // Composite literals of slice or map types may appear unparenthesized
      // (range []int{1, 2} {); more expression follows their closing brace.
      const next = tokens[after(p, i)];
      const continues = next && next.kind === "op" && !["}", ")", ";"].includes(next.text);
      if (!continues) return i;
      i = after(p, i) - 1;
    } else if (isOpener(token)) {
      i = after(p, i) - 1;
    }
  }
  return -1;
}

/** Init statement of an if/switch header: declarations visible to the whole statement. */
function parseInit(p: Parser, scope: ScopeNode, from: number, body: number): number {
  const semi = findTop(p, from, body, ";");
  if (semi < 0) return from;
  parseSimple(p, scope, from, semi, p.tokens[semi].from);
  return semi + 1;
}

function statementScope(p: Parser, scope: ScopeNode, index: number): ScopeNode {
  return newScope(scope, p.tokens[index].from, p.tokens[index].to, false);
}

function closeScope(p: Parser, node: ScopeNode, next: number): number {
  node.to = Math.max(node.to, p.tokens[Math.min(next, p.tokens.length) - 1].to);
  return next;
}

function parseIf(p: Parser, scope: ScopeNode, i: number, end: number): number {
  const { tokens } = p;
  const body = headerBody(p, i + 1, end);
  if (body < 0) {
    const stop = statementEnd(p, i + 1, end);
    scanExpr(p, scope, i + 1, stop);
    return stop + 1;
  }
  // The if statement is an implicit block: init variables are visible in
  // every branch, including else and else-if.
  const node = statementScope(p, scope, i);
  scanExpr(p, node, parseInit(p, node, i + 1, body), body);
  let next = parseBlock(p, node, body);
  if (tokens[next]?.text === "else") {
    if (tokens[next + 1]?.text === "if") next = parseIf(p, node, next + 1, end);
    else if (tokens[next + 1]?.text === "{") next = parseBlock(p, node, next + 1);
  }
  return closeScope(p, node, next);
}

function parseFor(p: Parser, scope: ScopeNode, i: number, end: number): number {
  const { tokens } = p;
  const body = headerBody(p, i + 1, end);
  if (body < 0) return statementEnd(p, i + 1, end) + 1;
  const node = statementScope(p, scope, i);
  const range = findTop(p, i + 1, body, "range");
  if (range >= 0) {
    const define = findTop(p, i + 1, range, ":=");
    const names = define >= 0 ? identList(p, i + 1, define) : null;
    const operand = textOf(p, range + 1, body);
    names?.forEach((name, index) => {
      addEntry(p, node, name, "range", tokens[body].from, { initExpr: operand, rangeRole: index === 0 ? "key" : "value" });
    });
    scanExpr(p, node, range + 1, body);
  } else {
    const first = findTop(p, i + 1, body, ";");
    if (first >= 0) {
      parseSimple(p, node, i + 1, first, tokens[first].from);
      scanExpr(p, node, first + 1, body);
    } else {
      scanExpr(p, node, i + 1, body);
    }
  }
  return closeScope(p, node, parseBlock(p, node, body));
}

/** Index of "(" in a depth-0 ".(type)" guard within [from, to), or -1. */
function typeGuard(p: Parser, from: number, to: number): number {
  const { tokens } = p;
  for (let i = from; i < to; i++) {
    if (tokens[i].text === "." && tokens[i + 1]?.text === "(" && tokens[i + 2]?.text === "type") return i + 1;
    if (isOpener(tokens[i])) i = after(p, i) - 1;
  }
  return -1;
}

interface Guard {
  name: Token;
  operand: string;
}

/**
 * Case clauses of a switch or select body. Each clause is an implicit block;
 * a type switch variable is declared in every clause with that clause's type
 * when it lists exactly one.
 */
function parseClauses(p: Parser, scope: ScopeNode, body: number, guard: Guard | null): void {
  const { tokens } = p;
  const close = after(p, body) - 1;
  const heads: number[] = [];
  for (let i = body + 1; i < close; i++) {
    if (tokens[i].kind === "kw" && (tokens[i].text === "case" || tokens[i].text === "default")) heads.push(i);
    else if (isOpener(tokens[i])) i = after(p, i) - 1;
  }
  heads.forEach((head, index) => {
    const clauseEnd = index + 1 < heads.length ? heads[index + 1] : close;
    const colon = findTop(p, head + 1, clauseEnd, ":");
    if (colon < 0) return;
    const node = newScope(scope, tokens[head].from, tokens[clauseEnd - 1]?.to ?? tokens[head].to, false);
    if (guard) {
      const types = splitList(p, head + 1, colon);
      const single = tokens[head].text === "case" && types.length === 1 ? textOf(p, types[0][0], types[0][1]) : "";
      addEntry(p, node, guard.name, "typeSwitch", tokens[colon].to, {
        typeExpr: single === "nil" ? "" : single,
        initExpr: guard.operand,
      });
    } else {
      // select: "case v, ok := <-ch:" declares in the clause.
      parseSimple(p, node, head + 1, colon, tokens[colon].to);
    }
    parseStatements(p, node, colon + 1, clauseEnd);
  });
}

function parseSwitch(p: Parser, scope: ScopeNode, i: number, end: number): number {
  const { tokens } = p;
  const body = headerBody(p, i + 1, end);
  if (body < 0) return statementEnd(p, i + 1, end) + 1;
  const node = statementScope(p, scope, i);
  const tag = parseInit(p, node, i + 1, body);
  const paren = typeGuard(p, tag, body);
  let guard: Guard | null = null;
  if (paren >= 0) {
    const define = findTop(p, tag, paren, ":=");
    const operand = textOf(p, define >= 0 ? define + 1 : tag, paren - 1);
    if (define === tag + 1 && tokens[tag].kind === "id" && tokens[tag].text !== "_") {
      guard = { name: tokens[tag], operand };
      // The header identifier itself, for hovers on the declaration.
      addEntry(p, node, tokens[tag], "typeSwitch", Number.MAX_SAFE_INTEGER, { initExpr: operand });
    }
    scanExpr(p, node, define >= 0 ? define + 1 : tag, paren);
  } else {
    scanExpr(p, node, tag, body);
  }
  p.tree.blocks.add(body);
  parseClauses(p, node, body, guard);
  return closeScope(p, node, after(p, body));
}

function parseSelect(p: Parser, scope: ScopeNode, i: number, end: number): number {
  const body = p.tokens[i + 1]?.text === "{" ? i + 1 : -1;
  if (body < 0) return statementEnd(p, i + 1, end) + 1;
  p.tree.blocks.add(body);
  parseClauses(p, scope, body, null);
  return after(p, body);
}

/** Spec ranges of a var/const/type declaration and the index after it. */
function declSpecs(p: Parser, i: number, end: number): { specs: [number, number][]; next: number } {
  if (p.tokens[i + 1]?.text === "(") {
    const close = after(p, i + 1);
    const specs: [number, number][] = [];
    for (let s = i + 2; s < close - 1; ) {
      const e = statementEnd(p, s, close - 1);
      if (e > s) specs.push([s, e]);
      s = e + 1;
    }
    return { specs, next: close };
  }
  const e = statementEnd(p, i + 1, end);
  return { specs: [[i + 1, e]], next: e + 1 };
}

/** var/const declarations; scope null at package level. */
function parseValueDecl(p: Parser, scope: ScopeNode | null, i: number, end: number, kind: "var" | "const"): number {
  const { tokens } = p;
  const { specs, next } = declSpecs(p, i, end);
  let previous: { type: string; values: string[] } | null = null;
  for (const [s, e] of specs) {
    const names: Token[] = [];
    let k = s;
    while (k < e && tokens[k].kind === "id") {
      names.push(tokens[k++]);
      if (tokens[k]?.text !== ",") break;
      k++;
    }
    if (names.length === 0) continue;
    const eq = findTop(p, k, e, "=");
    let type = textOf(p, k, eq < 0 ? e : eq);
    let values = eq < 0 ? [] : splitList(p, eq + 1, e).map(([a, b]) => textOf(p, a, b));
    // An omitted constant list repeats the previous one (iota).
    if (kind === "const" && !type && values.length === 0 && previous) ({ type, values } = previous);
    previous = { type, values };
    const visibleFrom = tokens[e]?.from ?? tokens[e - 1].to;
    names.forEach((name, index) => {
      if (!scope) {
        p.tree.declared.add(name.from);
        return;
      }
      addEntry(p, scope, name, kind, visibleFrom, {
        typeExpr: type,
        initExpr: values.length === names.length ? values[index] : values.length === 1 ? values[0] : undefined,
        initIndex: values.length === 1 && names.length > 1 ? index : undefined,
      });
    });
    if (eq < 0) continue;
    if (scope) scanExpr(p, scope, eq + 1, e);
    else {
      // Package-level func literals: var handler = func(w, r) {...}.
      for (let f = eq + 1; f < e; f++) {
        if (tokens[f].text === "func" && tokens[f + 1]?.text === "(" && literalContext(tokens[f - 1])) {
          f = parseFunc(p, null, f, false, names[0].text) - 1;
        }
      }
    }
  }
  return next;
}

/** Mark struct field and interface method names of a type literal as declarations. */
function markMembers(p: Parser, from: number, to: number): void {
  const { tokens } = p;
  for (let i = from; i < to; i++) {
    const token = tokens[i];
    if ((token.text !== "struct" && token.text !== "interface") || tokens[i + 1]?.text !== "{") continue;
    const close = after(p, i + 1) - 1;
    for (let s = i + 2; s < close; ) {
      const e = statementEnd(p, s, close);
      const names = tokens[s]?.kind === "id" && tokens[s + 1]?.text !== "." ? identListPrefix(p, s, e) : [];
      if (token.text === "interface" && tokens[s]?.kind === "id" && tokens[s + 1]?.text === "(") names.push(tokens[s]);
      for (const name of names) {
        p.tree.declared.add(name.from);
        p.tree.members.add(name.from);
      }
      markMembers(p, s, e);
      s = e + 1;
    }
    i = close;
  }
}

/** Leading "a, b" names followed by a type ("a, b int"); empty for embedded types. */
function identListPrefix(p: Parser, from: number, to: number): Token[] {
  const names: Token[] = [];
  let k = from;
  while (k < to && p.tokens[k].kind === "id") {
    names.push(p.tokens[k++]);
    if (p.tokens[k]?.text !== ",") break;
    k++;
  }
  return k < to && startsType(p.tokens[k]) ? names : [];
}

function parseTypeDecl(p: Parser, scope: ScopeNode | null, i: number, end: number): number {
  const { tokens } = p;
  const { specs, next } = declSpecs(p, i, end);
  for (const [s, e] of specs) {
    const name = tokens[s];
    if (name?.kind !== "id") continue;
    markMembers(p, s + 1, e);
    let k = s + 1;
    // Type parameters touch the name; an array type is separated by a space.
    const generic = tokens[k]?.text === "[" && tokens[k].from === name.to;
    if (!scope) {
      p.tree.declared.add(name.from);
      if (generic) {
        // type List[T any] struct{...}: T is visible throughout the spec.
        const node = newScope(null, name.from, tokens[e - 1].to, false);
        p.tree.roots.push(node);
        declareParams(p, node, k, "type", name.from);
      }
      continue;
    }
    if (generic) k = after(p, k);
    if (tokens[k]?.text === "=") k++;
    // A type's scope starts at its identifier, so recursive types resolve.
    addEntry(p, scope, name, "type", name.from, { typeExpr: textOf(p, k, e) });
  }
  return next;
}

/**
 * Struct fields and parameter names of func types (not literals or
 * declarations) declare no variables; remember them so that a lookup on such
 * an identifier does not land on a same-name variable outside.
 */
function markNonVariables(p: Parser): void {
  const { tokens, tree } = p;
  markMembers(p, 0, tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind !== "kw" || token.text !== "func" || tokens[i + 1]?.text !== "(") continue;
    const previous = tokens[i - 1];
    // Declarations and statement-level literals start a statement.
    if (!previous || isSemi(previous)) continue;
    if (literalContext(previous) && tokens[funcLitEnd(p, i) - 1]?.text === "}") continue;
    const scratch = newScope(null, 0, 0, false);
    const sink: Parser = { ...p, tree: { ...tree, declared: new Set() } };
    const params = i + 1;
    declareParams(sink, scratch, params, "param", 0);
    const results = after(p, params);
    if (tokens[results]?.text === "(") declareParams(sink, scratch, results, "result", 0);
    for (const entry of scratch.entries) {
      tree.declared.add(entry.binding.offset);
      tree.members.add(entry.binding.offset);
    }
  }
}

function buildTree(a: Analysis): ScopeTree {
  const tree: ScopeTree = { roots: [], funcs: [], declared: new Set(), members: new Set(), blocks: new Set() };
  const p: Parser = { a, tokens: a.tokens, pair: a.pair, tree };
  const { tokens } = p;
  markNonVariables(p);
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    const start = i;
    if (token.kind === "kw" && token.text === "func") i = parseFunc(p, null, i, true);
    else if (token.kind === "kw" && (token.text === "var" || token.text === "const")) {
      i = parseValueDecl(p, null, i, tokens.length, token.text);
    } else if (token.kind === "kw" && token.text === "type") i = parseTypeDecl(p, null, i, tokens.length);
    else if (isOpener(token)) i = after(p, i);
    if (i <= start) i = start + 1;
  }
  return tree;
}

function parserOf(a: Analysis): Parser {
  a.scopes ??= buildTree(a);
  return { a, tokens: a.tokens, pair: a.pair, tree: a.scopes };
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

/** Unquoted content of a string literal token (import paths have no escapes). */
function literalValue(a: Analysis, token: Token): string {
  const raw = a.text.slice(token.from, token.to);
  const closed = raw.length > 1 && raw.endsWith(token.text);
  return raw.slice(1, closed ? -1 : undefined);
}

function importsOf(a: Analysis): GoImportSpec[] {
  if (a.imports) return a.imports;
  const { tokens } = a;
  const specs: GoImportSpec[] = [];
  // [alias] "path"; returns the index after the spec.
  const spec = (index: number): number => {
    let i = index;
    const alias = tokens[i]?.kind === "id" || tokens[i]?.text === "." ? tokens[i++] : null;
    const literal = tokens[i];
    if (literal?.kind !== "str") return i + 1;
    const item: GoImportSpec = {
      path: literalValue(a, literal),
      line: positionOf(a, literal.from).line,
      from: literal.from,
      to: literal.to,
    };
    if (alias) Object.assign(item, { alias: alias.text, aliasFrom: alias.from, aliasTo: alias.to });
    specs.push(item);
    return i + 1;
  };
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.kind === "kw" && token.text === "import") {
      if (tokens[i + 1]?.text !== "(") {
        i = spec(i + 1);
        continue;
      }
      const close = a.pair[i + 1] < 0 ? tokens.length : a.pair[i + 1];
      for (let k = i + 2; k < close; ) {
        if (isSemi(tokens[k])) k++;
        else {
          k = spec(k);
          while (k < close && !isSemi(tokens[k])) k++;
        }
      }
      i = close + 1;
      continue;
    }
    // Imports precede every other declaration.
    if (token.kind === "kw" && ["func", "type", "var", "const"].includes(token.text)) break;
    i++;
  }
  a.imports = specs;
  return specs;
}

/** Import declarations after the package clause. */
export function parseGoImportSpecs(text: string): GoImportSpec[] {
  return typeof text === "string" ? importsOf(analysisOf(text)).map((spec) => ({ ...spec })) : [];
}

/** Best guess of the package name an import path declares (goimports' rule). */
export function guessGoPackageName(importPath: string): string {
  const parts = String(importPath ?? "").split("/").filter(Boolean);
  let base = parts[parts.length - 1] ?? "";
  if (/^v\d+$/.test(base) && parts.length > 1) base = parts[parts.length - 2];
  base = base.replace(/^go-/, "");
  const cut = base.search(/[^\p{L}\p{Nd}_]/u);
  return cut >= 0 ? base.slice(0, cut) : base;
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

/** Token containing offset, or an identifier ending exactly there; -1 otherwise. */
function tokenIndexAt(a: Analysis, offset: number): number {
  const { tokens } = a;
  let low = 0;
  let high = tokens.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (tokens[mid].from <= offset) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  const contains = (k: number) => k >= 0 && tokens[k].from <= offset && offset < tokens[k].to;
  if (contains(found) && tokens[found].kind === "id") return found;
  // A caret right after a word (before "." or "(") still means that word.
  for (let k = found; k >= 0 && k >= found - 2; k--) {
    if (tokens[k].kind === "id" && tokens[k].to === offset) return k;
  }
  return contains(found) ? found : -1;
}

function wordAt(text: string, offset: number): { from: number; to: number } | null {
  let from = offset;
  while (from > 0 && identPart(text.charCodeAt(from - 1), text[from - 1])) from--;
  let to = offset;
  while (to < text.length && identPart(text.charCodeAt(to), text[to])) to++;
  return to > from && identStart(text.charCodeAt(from), text[from]) ? { from, to } : null;
}

function enclosingOpener(p: Parser, index: number): number {
  for (let k = index - 1; k >= 0; k--) {
    const token = p.tokens[k];
    if (token.kind !== "op") continue;
    if (token.text === ")" || token.text === "]" || token.text === "}") {
      if (p.pair[k] < 0) return -1;
      k = p.pair[k];
    } else if (token.text === "(" || token.text === "[" || token.text === "{") return k;
  }
  return -1;
}

/** Literal type of the composite literal opened at brace, following elided element types. */
function compositeTypeAt(p: Parser, brace: number, depth: number): string | undefined {
  const { tokens } = p;
  const prev = tokens[brace - 1];
  if (!prev || depth > 4) return undefined;
  if (prev.kind === "op" && (prev.text === "{" || prev.text === "," || prev.text === ":")) {
    const outer = enclosingOpener(p, brace);
    if (outer < 0 || tokens[outer].text !== "{" || p.tree.blocks.has(outer)) return undefined;
    const outerType = compositeTypeAt(p, outer, depth + 1);
    if (!outerType) return undefined;
    const isMap = outerType.startsWith("map[");
    // A struct field value's type is not known here.
    if (prev.text === ":" && !isMap && !outerType.startsWith("[")) return undefined;
    return goElemType(outerType, isMap && prev.text !== ":" ? "key" : "value") ?? undefined;
  }
  let k = brace - 1;
  while (k >= 0) {
    const token = tokens[k];
    if (token.kind === "op" && (token.text === "]" || token.text === "}") && p.pair[k] >= 0) k = p.pair[k] - 1;
    else if (token.kind === "id" || (token.kind === "op" && token.text === ".")) k--;
    else if (token.kind === "op" && token.text === "*" && tokens[k - 1]?.text === "]") k--;
    else if (token.kind === "kw" && ["map", "struct", "interface", "chan"].includes(token.text)) k--;
    else break;
  }
  return k + 1 < brace ? textOf(p, k + 1, brace) : undefined;
}

/** The identifier under the cursor and its syntactic context. */
export function goCursorAt(text: string, offset: number): GoCursor | null {
  if (typeof text !== "string" || !(offset >= 0) || offset > text.length) return null;
  const a = analysisOf(text);
  const { tokens } = a;
  const index = tokenIndexAt(a, offset);
  const token = index >= 0 ? tokens[index] : undefined;
  const make = (from: number, to: number): GoCursor => ({
    name: text.slice(from, to),
    from,
    to,
    ...positionOf(a, from),
    qualifier: [],
    complexQualifier: false,
    inCommentOrString: false,
    isCall: false,
    isDeclarationSite: false,
  });
  if (token?.kind === "str") {
    const word = wordAt(text, offset);
    const spec = importsOf(a).find((item) => item.from === token.from);
    if (!word && !spec) return null;
    const cursor = make(word?.from ?? token.from + 1, word?.to ?? token.to - 1);
    if (spec) cursor.importSpec = { ...spec };
    else cursor.inCommentOrString = true;
    return cursor;
  }
  if (token?.kind !== "id") {
    // A word in a blanked region outside literals sits in a comment.
    const word = token ? null : wordAt(text, offset);
    if (!word || a.blank[word.from] === text[word.from]) return null;
    const cursor = make(word.from, word.to);
    cursor.inCommentOrString = true;
    return cursor;
  }
  const cursor = make(token.from, token.to);
  const alias = importsOf(a).find((item) => item.aliasFrom === token.from);
  if (alias) {
    cursor.importSpec = { ...alias };
    return cursor;
  }
  const p = parserOf(a);
  cursor.isDeclarationSite = p.tree.declared.has(token.from);
  // Selector chain to the left: a.b.Name, or a receiver expression such as
  // f(x).Name, a[i].Name, x.(T).Name, (expr).Name or T{}.Name.
  const dot = tokens[index - 1];
  if (dot?.kind === "op" && dot.text === ".") {
    const chain: string[] = [];
    let complex = false;
    let start = index - 1;
    let j = index - 2;
    for (let guard = 0; guard < 64 && j >= 0; guard++) {
      const t = tokens[j];
      if (t.kind === "id") {
        chain.unshift(t.text);
        start = j;
        if (tokens[j - 1]?.kind === "op" && tokens[j - 1].text === ".") {
          j -= 2;
          continue;
        }
        break;
      }
      if (t.kind === "op" && (t.text === ")" || t.text === "]" || t.text === "}") && p.pair[j] >= 0) {
        const open = p.pair[j];
        const before = tokens[open - 1];
        complex = true;
        start = open;
        if (t.text === ")" && before?.kind === "op" && before.text === ".") {
          j = open - 2;
          continue;
        }
        if (before && (before.kind === "id" || (before.kind === "op" && [")", "]", "}"].includes(before.text)))) {
          j = open - 1;
          continue;
        }
        break;
      }
      if (t.kind === "str" || t.kind === "num") {
        complex = true;
        start = j;
      }
      break;
    }
    if (start < index - 1) {
      if (complex) {
        cursor.complexQualifier = true;
        cursor.qualifierExpr = textOf(p, start, index - 1);
      } else {
        cursor.qualifier = chain;
      }
    }
  }
  let next = index + 1;
  if (tokens[next]?.text === "[" && tokens[next].from === token.to) next = after(p, next);
  cursor.isCall = tokens[next]?.kind === "op" && tokens[next].text === "(";
  const colon = tokens[index + 1];
  const prev = tokens[index - 1];
  const keyPosition = prev?.kind === "op" && (prev.text === "{" || prev.text === ",");
  if (colon?.kind === "op" && colon.text === ":" && keyPosition) {
    const brace = enclosingOpener(p, index);
    if (brace >= 0 && tokens[brace].text === "{" && !p.tree.blocks.has(brace)) {
      const type = compositeTypeAt(p, brace, 0);
      if (type) cursor.compositeType = type;
    }
  }
  return cursor;
}

function innermostScope(tree: ScopeTree, offset: number): ScopeNode | null {
  let nodes = tree.roots;
  let found: ScopeNode | null = null;
  for (;;) {
    const next = nodes.find((node) => node.from <= offset && offset <= node.to);
    if (!next) return found;
    found = next;
    nodes = next.children;
  }
}

/** Innermost local binding of name visible at offset (its own declaration included). */
export function findGoBinding(text: string, name: string, offset: number): GoBinding | null {
  if (typeof text !== "string" || !name) return null;
  const a = analysisOf(text);
  const { tree } = parserOf(a);
  const index = tokenIndexAt(a, offset);
  if (index >= 0 && a.tokens[index].text === name && tree.members.has(a.tokens[index].from)) return null;
  const previous = index > 0 && a.tokens[index].text === name ? a.tokens[index - 1] : undefined;
  // Labels live in their own namespace: break, continue and goto name them.
  const label = previous?.kind === "kw" && ["break", "continue", "goto"].includes(previous.text);
  for (let node = innermostScope(tree, offset); node; node = node.parent) {
    let best: Entry | null = null;
    for (const entry of node.entries) {
      const { binding } = entry;
      if (binding.name !== name) continue;
      if (offset >= binding.offset && offset <= entry.nameTo) return { ...binding };
      if ((binding.kind === "label") !== label || entry.visibleFrom > offset) continue;
      if (!best || binding.offset > best.binding.offset) best = entry;
    }
    if (best) return { ...best.binding };
  }
  return null;
}

/** The top-level func declaration (or package-level func literal) containing offset. */
export function enclosingGoFunc(text: string, offset: number): GoFuncContext | null {
  if (typeof text !== "string") return null;
  const { tree } = parserOf(analysisOf(text));
  const found = tree.funcs.find((item) => item.from <= offset && offset <= item.context.bodyTo);
  if (!found) return null;
  const { receiver, ...rest } = found.context;
  return receiver ? { ...rest, receiver: { ...receiver } } : { ...rest };
}

// ---------------------------------------------------------------------------
// Type expressions
// ---------------------------------------------------------------------------

const PREDECLARED_TYPES = new Set([
  "bool", "byte", "comparable", "complex64", "complex128", "error", "float32", "float64", "int",
  "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16", "uint32",
  "uint64", "uintptr", "any",
]);

const INTEGER_TYPES = new Set([
  "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
  "byte", "rune",
]);

/** Index of the bracket closing text[open] in a type string, or -1. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "[" || ch === "(" || ch === "{") depth++;
    else if (ch === "]" || ch === ")" || ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Comma-separated types at depth 0, parameter names dropped ("k K" -> "K"). */
function splitTypes(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === "[" || ch === "(" || ch === "{") depth++;
    else if (ch === "]" || ch === ")" || ch === "}") depth--;
    else if ((ch === "," && depth === 0) || i === text.length) {
      const part = text.slice(start, i).trim();
      const named = /^[\p{L}_][\p{L}\p{Nd}_]*\s+(\S[\s\S]*)$/u.exec(part);
      if (part) parts.push(named && !/^(?:chan|func|map|struct|interface)\b/.test(part) ? named[1] : part);
      start = i + 1;
    }
  }
  return parts;
}

/** Named base type of a type expression; null for unnamed and predeclared types. */
export function goTypeBase(typeExpr: string): GoTypeRef | null {
  let text = String(typeExpr ?? "").trim();
  let pointer = false;
  for (let guard = 0; guard < 8; guard++) {
    if (text.startsWith("*")) {
      pointer = true;
      text = text.slice(1).trim();
    } else if (text.startsWith("(") && closingBracket(text, 0) === text.length - 1) {
      text = text.slice(1, -1).trim();
    } else break;
  }
  const match = /^([\p{L}_][\p{L}\p{Nd}_]*)(?:\s*\.\s*([\p{L}_][\p{L}\p{Nd}_]*))?\s*(\[[\s\S]*\])?$/u.exec(text);
  if (!match || KEYWORDS.has(match[1])) return null;
  if (match[3] && closingBracket(match[3], 0) !== match[3].length - 1) return null;
  if (match[2]) return { pkg: match[1], name: match[2], pointer };
  return PREDECLARED_TYPES.has(match[1]) ? null : { name: match[1], pointer };
}

/**
 * Element type produced by ranging over or indexing a value of typeExpr:
 * key is the first range variable, value the second, index the result of x[i].
 */
export function goElemType(typeExpr: string, role: "key" | "value" | "index"): string | null {
  let text = String(typeExpr ?? "").trim();
  if (text.startsWith("...")) text = "[]" + text.slice(3);
  // A pointer to an array ranges and indexes like the array.
  if (/^\*\s*\[/.test(text)) text = text.replace(/^\*\s*/, "");
  if (text.startsWith("[")) {
    const close = closingBracket(text, 0);
    const elem = close < 0 ? "" : text.slice(close + 1).trim();
    return elem ? (role === "key" ? "int" : elem) : null;
  }
  if (text.startsWith("map[")) {
    const close = closingBracket(text, 3);
    if (close < 0) return null;
    return (role === "key" ? text.slice(4, close) : text.slice(close + 1)).trim() || null;
  }
  if (text === "string") return role === "key" ? "int" : role === "value" ? "rune" : "byte";
  // A channel range has a single variable, in key position.
  const chan = /^(?:<-\s*)?chan\b(?:\s*<-)?\s*([\s\S]+)$/.exec(text);
  if (chan) return role === "index" ? null : chan[1].trim();
  // Range over an integer (Go 1.22) yields that integer type.
  if (INTEGER_TYPES.has(text)) return role === "key" ? text : null;
  if (role === "index") return null;
  // Range over functions (Go 1.23): iter.Seq[V], iter.Seq2[K, V], func(yield func(K, V) bool).
  const seq = /^iter\s*\.\s*Seq(2?)\s*\[([\s\S]+)\]$/.exec(text);
  if (seq) {
    const args = splitTypes(seq[2]);
    return (role === "key" ? args[0] : seq[1] ? args[1] : undefined) ?? null;
  }
  const push = /^func\s*\(\s*(?:[\p{L}_][\p{L}\p{Nd}_]*\s+)?func\s*\(([\s\S]*)\)\s*bool\s*\)$/u.exec(text);
  if (push) {
    const args = splitTypes(push[1]);
    return (role === "key" ? args[0] : args[1]) ?? null;
  }
  return null;
}
