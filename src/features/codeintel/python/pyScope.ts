/**
 * Python lexical and scope analysis for cursor-based navigation.
 *
 * Lume runs no Python language server, so go-to-definition and hover need a
 * cheap structural reading of the open file: the identifier under the cursor,
 * the attribute chain that qualifies it, the imports with their positions and
 * the local binding (parameter, assignment, loop/with/except target, walrus,
 * comprehension variable, match capture, nested def/class) a name refers to
 * under Python's scoping rules. Names outside the file are resolved elsewhere
 * (the Rust module index).
 *
 * A tokenizer (comments and string contents blanked, logical lines joined
 * across brackets and backslashes) feeds a statement scanner that recovers
 * indentation blocks, lambdas and comprehensions without building an AST. It
 * tolerates partial input, never throws, and memoizes the analysis per text.
 *
 * Self-contained on purpose (no runtime imports) so plain Node can test it.
 */

export interface PyToken {
  t: "name" | "op" | "num" | "str";
  /** Token text; empty for string literals (slice the source instead). */
  v: string;
  from: number;
  to: number;
  /** Bracket depth inside the logical line; a bracket pair has its outer depth. */
  depth: number;
}

/** One logical line (statement), possibly spanning physical lines. */
export interface PyLine {
  /** Token index range [start, end). */
  start: number;
  end: number;
  /** Indentation width, tabs expanded to multiples of 8. */
  indent: number;
  from: number;
  to: number;
  /** Started after a ";" on the same physical line. */
  semi: boolean;
}

export interface PyImportSpec {
  /** "import" for import a.b [as c], "from" for from m import n [as c]. */
  kind: "import" | "from";
  /** Dotted module path without the leading dots of a relative import. */
  module: string;
  /** Number of leading dots (0 = absolute). */
  level: number;
  /** from-imports: the imported name, "*" for a star import. */
  name?: string;
  alias?: string;
  /** Local name the statement binds ("a" for import a.b.c); "" for "*". */
  bound: string;
  /** Position of the bound name (alias, imported name or first segment). */
  offset: number;
  line: number;
  column: number;
  /** Module path segments with their offsets. */
  segments: { name: string; from: number; to: number }[];
  nameFrom?: number;
  aliasFrom?: number;
  /** Statement range. */
  from: number;
  to: number;
}

export type PyScopeKind = "module" | "class" | "function" | "lambda" | "comprehension";

export type PyBindingKind =
  | "param"
  | "var"
  | "for"
  | "with"
  | "except"
  | "walrus"
  | "comprehension"
  | "match"
  | "function"
  | "class"
  | "import"
  | "attribute";

export interface PyBinding {
  name: string;
  kind: PyBindingKind;
  /** Offset and 1-based position of the binding identifier. */
  offset: number;
  line: number;
  column: number;
  /** Annotation or obvious type (literal, constructor call), as written. */
  typeExpr?: string;
  /** Assigned value, loop iterable or context manager; one line, <= 200 chars. */
  initExpr?: string;
  /** "value": assigned; "iter": an element of initExpr; "enter": entered context. */
  role?: "value" | "iter" | "enter";
  /** Offsets of the value: a use inside it does not see this binding. */
  valueFrom?: number;
  valueTo?: number;
  /** Position inside a tuple target: for k, (a, b) in ... -> b: [1, 1]. */
  unpack?: number[];
  star?: "*" | "**";
  /** Parameters: the default value as written. */
  defaultExpr?: string;
  /** def/class header, collapsed to one line. */
  signature?: string;
  /** def: return annotation. */
  returns?: string;
  doc?: string;
  decorators?: string[];
  /** The scope a def/class binding opens. */
  scope?: PyScope;
  import?: PyImportSpec;
  /** First parameter of a method (self/cls): the class it denotes. */
  ofClass?: PyScope;
  /** cls of a classmethod: the class itself rather than an instance. */
  isClassRef?: boolean;
}

export interface PyScope {
  kind: PyScopeKind;
  /** def/class name; "" for module, lambda and comprehension scopes. */
  name: string;
  /** Header and body. */
  from: number;
  to: number;
  /**
   * End of the header (parameters, bases, annotations): those are evaluated
   * in the enclosing scope. Equals from for scopes without a header.
   */
  headerTo: number;
  /** Indentation of a def/class header, -1 for expression scopes. */
  indent: number;
  parent: PyScope | null;
  children: PyScope[];
  bindings: PyBinding[];
  globals: string[];
  nonlocals: string[];
  /** Class scopes: bases as written, and attributes assigned through self.x. */
  bases?: string[];
  attrs?: PyBinding[];
  /** Function scopes defined directly in a class body. */
  methodOf?: PyScope;
  /** The def/class binding in the enclosing scope. */
  binding?: PyBinding;
}

export interface PyAnalysis {
  text: string;
  /** Comments and string contents blanked (quotes and prefixes kept). */
  blank: string;
  /** Comments blanked, strings kept: source for signatures. */
  code: string;
  tokens: PyToken[];
  /** Open bracket token index -> matching close index (or tokens.length). */
  pairs: Map<number, number>;
  lines: PyLine[];
  module: PyScope;
  /** Every scope in source order, module first. */
  scopes: PyScope[];
  imports: PyImportSpec[];
  /** Module docstring. */
  doc?: string;
  lineStarts: number[];
}

export interface PyCursor {
  name: string;
  from: number;
  to: number;
  /** 1-based line and column of from. */
  line: number;
  column: number;
  /** Attribute chain to the left: a.b.name -> ["a", "b"]; [] for bare names. */
  qualifier: string[];
  /** The chain contains a call, subscript, literal or parenthesized part. */
  complexQualifier: boolean;
  /** Receiver expression (without the final dot), one line. */
  qualifierExpr?: string;
  /** In a comment or a string literal. */
  inCommentOrString: boolean;
  /** Followed by "(". */
  isCall: boolean;
  /** Keyword argument of a call, f(name=...): the callee expression. */
  keywordOf?: string;
  /** Inside an import statement: the module (and imported name) under the cursor. */
  importRef?: { spec: PyImportSpec; module: string; level: number; name?: string };
  /** The identifier is a binding site (def/class name, parameter, assignment target). */
  isDeclarationSite: boolean;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

const OPERATORS = [
  "**=", "//=", ">>=", "<<=", "...", "->", ":=", "**", "//", "==", "!=", "<=", ">=", "+=", "-=",
  "*=", "/=", "%=", "&=", "|=", "^=", "@=", "<<", ">>",
];
const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);
const NAME_START = /[A-Za-z_\u00C0-\uFFFF]/;
const NAME_PART = /[\w\u00C0-\uFFFF]/;
const NUMBER = /^(?:0[xXoObB]\w+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJ]?)/;
const RESYNC = /^[ \t]*(?:@|def\s|class\s|async\s+def\s)/;
/** Statements whose header ends in ":" followed by a block. */
const COMPOUND = new Set([
  "if", "elif", "else", "for", "while", "try", "except", "finally", "with", "def", "class",
  "async", "match", "case",
]);

/** A top-level ":" that ends a compound header with its body on the same line. */
function inlineBody(text: string, after: number, tokens: PyToken[], lineStart: number): boolean {
  const head = tokens[lineStart];
  if (!head || head.t !== "name" || !COMPOUND.has(head.v)) return false;
  // "lambda x: ..." inside a header at depth 0 owns its colon.
  let lambdas = 0;
  let colons = 0;
  for (let k = lineStart; k < tokens.length - 1; k++) {
    const token = tokens[k];
    if (token.depth !== 0) continue;
    if (token.t === "name" && token.v === "lambda") lambdas++;
    else if (token.t === "op" && token.v === ":") colons++;
  }
  if (lambdas > colons) return false;
  let j = after;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
  return j < text.length && text[j] !== "\n" && text[j] !== "\r" && text[j] !== "#";
}

/** Length of a string prefix (r, b, f, u, rb, ...) followed by a quote at i, or -1. */
function stringPrefix(text: string, i: number): number {
  let j = i;
  while (j < text.length && j - i < 2 && /[rRbBuUfF]/.test(text[j])) j++;
  for (let k = i; k <= j; k++) {
    if (text[k] === "'" || text[k] === '"') return k - i;
  }
  return -1;
}

/**
 * Scans the string literal starting at i (prefix included) and pushes one
 * "str" token. Contents are blanked in the analysis text; prefixes and
 * quotes stay so offsets and string boundaries remain visible. f-string
 * replacement fields are blanked too: names inside them count as string.
 */
function lexString(
  text: string,
  i: number,
  prefix: number,
  tokens: PyToken[],
  depth: number,
  wipe: (from: number, to: number, alsoCode: boolean) => void,
): number {
  const open = i + prefix;
  const quote = text[open];
  const triple = text.startsWith(quote.repeat(3), open);
  const width = triple ? 3 : 1;
  let j = open + width;
  // Unterminated literals end at the line break (or the end of the text).
  let end = text.length;
  let contentTo = text.length;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (!triple && ch === "\n") {
      end = contentTo = j;
      break;
    }
    if (ch === quote && (!triple || text.startsWith(quote.repeat(3), j))) {
      contentTo = j;
      end = j + width;
      break;
    }
    j++;
  }
  wipe(open + width, Math.min(contentTo, text.length), false);
  tokens.push({ t: "str", v: "", from: i, to: end, depth });
  return end;
}

interface Lexed {
  tokens: PyToken[];
  lines: PyLine[];
  pairs: Map<number, number>;
  blank: string;
  code: string;
}

function lex(text: string): Lexed {
  const tokens: PyToken[] = [];
  const lines: PyLine[] = [];
  const pairs = new Map<number, number>();
  const blank = text.split("");
  const code = text.split("");
  const stack: number[] = [];
  let lineStart = 0;
  let lineIndent = 0;
  let semi = false;
  let atLineHead = true;
  let i = 0;
  const endLine = (to: number) => {
    if (tokens.length > lineStart) {
      const first = tokens[lineStart];
      lines.push({ start: lineStart, end: tokens.length, indent: lineIndent, from: first.from, to, semi });
    }
    lineStart = tokens.length;
    stack.length = 0;
  };
  const wipe = (from: number, to: number, alsoCode: boolean) => {
    for (let k = from; k < to; k++) {
      if (text[k] === "\n") continue;
      blank[k] = " ";
      if (alsoCode) code[k] = " ";
    }
  };
  while (i < text.length) {
    const ch = text[i];
    if (atLineHead) {
      // Indentation counts only for the first physical line of a statement.
      let width = 0;
      let j = i;
      while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\f")) {
        width = text[j] === "\t" ? (Math.floor(width / 8) + 1) * 8 : width + 1;
        j++;
      }
      if (tokens.length === lineStart && stack.length === 0) {
        lineIndent = width;
        semi = false;
      }
      atLineHead = false;
      i = j;
      continue;
    }
    if (ch === "\n") {
      // Unclosed brackets would swallow the rest of a partially typed file:
      // a def, class or decorator line closes them.
      if (stack.length > 0 && RESYNC.test(text.slice(i + 1, i + 40))) stack.length = 0;
      if (stack.length === 0) endLine(i);
      atLineHead = true;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f") {
      i++;
      continue;
    }
    if (ch === "#") {
      let j = text.indexOf("\n", i);
      if (j < 0) j = text.length;
      wipe(i, j, true);
      i = j;
      continue;
    }
    if (ch === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
      i += text[i + 1] === "\n" ? 2 : 3;
      continue;
    }
    const prefix = NAME_START.test(ch) || ch === "'" || ch === '"' ? stringPrefix(text, i) : -1;
    if (prefix >= 0) {
      i = lexString(text, i, prefix, tokens, stack.length, wipe);
      continue;
    }
    if (NAME_START.test(ch)) {
      let j = i + 1;
      while (j < text.length && NAME_PART.test(text[j])) j++;
      tokens.push({ t: "name", v: text.slice(i, j), from: i, to: j, depth: stack.length });
      i = j;
      continue;
    }
    const isDigit = (ch >= "0" && ch <= "9") || (ch === "." && /\d/.test(text[i + 1] ?? ""));
    const number = isDigit ? NUMBER.exec(text.slice(i, i + 64)) : null;
    if (number && number[0].length > 0) {
      tokens.push({ t: "num", v: number[0], from: i, to: i + number[0].length, depth: stack.length });
      i += number[0].length;
      continue;
    }
    const op = OPERATORS.find((candidate) => text.startsWith(candidate, i)) ?? ch;
    if (CLOSERS.has(op)) {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, tokens.length);
    }
    tokens.push({ t: "op", v: op, from: i, to: i + op.length, depth: stack.length });
    if (OPENERS.has(op)) stack.push(tokens.length - 1);
    i += op.length;
    if (op === ";" && stack.length === 0) {
      endLine(i - 1);
      semi = true;
    } else if (op === ":" && stack.length === 0 && inlineBody(text, i, tokens, lineStart)) {
      // "if x: y" splits into a header line and a deeper body line, so the
      // block structure matches the multi-line form.
      endLine(i);
      lineIndent += 1;
      semi = true;
    }
  }
  endLine(text.length);
  return { tokens, lines, pairs, blank: blank.join(""), code: code.join("") };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max = 200): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export function pyLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

/** 1-based line and column (UTF-16 units) of an offset. */
export function pyPositionAt(starts: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - starts[low] + 1 };
}

/** Docstring text cleaned like inspect.cleandoc. */
export function cleanDocstring(raw: string): string {
  const lines = raw.replace(/\t/g, "        ").split("\n");
  let margin = Infinity;
  for (const line of lines.slice(1)) {
    const content = line.trimStart();
    if (content.length > 0) margin = Math.min(margin, line.length - content.length);
  }
  const out = [lines[0].trim(), ...lines.slice(1).map((line) => (margin === Infinity ? line : line.slice(margin)).trimEnd())];
  while (out.length > 0 && out[0] === "") out.shift();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

/** Value of a plain or raw string literal token (prefix and quotes stripped). */
function literalText(source: string): string | null {
  const match = /^([rRuU]{0,2})('''|"""|'|")([\s\S]*)$/.exec(source);
  if (!match || /[bBfF]/.test(match[1])) return null;
  const quote = match[2];
  let body = match[3];
  if (body.endsWith(quote)) body = body.slice(0, body.length - quote.length);
  if (/[rR]/.test(match[1])) return body;
  return body.replace(/\\(\n|\\|'|"|n|t)/g, (_, ch: string) =>
    ch === "\n" ? "" : ch === "n" ? "\n" : ch === "t" ? "\t" : ch,
  );
}

/** Splits [start, end) at op tokens equal to sep sitting at depth. */
function splitAt(tokens: PyToken[], start: number, end: number, depth: number, sep = ","): [number, number][] {
  const parts: [number, number][] = [];
  let from = start;
  for (let k = start; k < end; k++) {
    const token = tokens[k];
    if (token.t === "op" && token.v === sep && token.depth === depth) {
      parts.push([from, k]);
      from = k + 1;
    }
  }
  parts.push([from, end]);
  return parts.filter(([a, b]) => b > a);
}

function findOp(tokens: PyToken[], start: number, end: number, depth: number, op: string): number {
  for (let k = start; k < end; k++) {
    if (tokens[k].t === "op" && tokens[k].v === op && tokens[k].depth === depth) return k;
  }
  return -1;
}

function isName(token: PyToken | undefined, value?: string): boolean {
  return !!token && token.t === "name" && (value === undefined || token.v === value);
}

function isOp(token: PyToken | undefined, value: string): boolean {
  return !!token && token.t === "op" && token.v === value;
}

export const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
  "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
  "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

// ---------------------------------------------------------------------------
// Scope builder
// ---------------------------------------------------------------------------

interface PendingAttr {
  owner: PyToken;
  name: PyToken;
  extra: Partial<PyBinding>;
}

interface Build extends Lexed {
  text: string;
  starts: number[];
  scopes: PyScope[];
  imports: PyImportSpec[];
  attrs: PendingAttr[];
}

/** Source of the token range [s, e) on one line, comments removed. */
function src(b: Build, s: number, e: number, max = 200): string {
  if (e <= s) return "";
  return clip(collapse(b.code.slice(b.tokens[s].from, b.tokens[e - 1].to)), max);
}

function newScope(b: Build, kind: PyScopeKind, parent: PyScope, from: number, extra: Partial<PyScope> = {}): PyScope {
  const scope: PyScope = {
    kind,
    name: "",
    from,
    to: from,
    headerTo: from,
    indent: -1,
    parent,
    children: [],
    bindings: [],
    globals: [],
    nonlocals: [],
    ...extra,
  };
  parent.children.push(scope);
  b.scopes.push(scope);
  return scope;
}

function bind(b: Build, scope: PyScope, token: PyToken, kind: PyBindingKind, extra: Partial<PyBinding> = {}): PyBinding {
  const { line, column } = pyPositionAt(b.starts, token.from);
  const binding: PyBinding = { name: token.v, kind, offset: token.from, line, column, ...extra };
  scope.bindings.push(binding);
  return binding;
}

/** Obvious type of a literal expression: "str", "int", "list", ... */
function literalType(b: Build, s: number, e: number): string | undefined {
  const { tokens } = b;
  if (e <= s) return undefined;
  const first = tokens[s];
  if (first.t === "str") {
    for (let k = s; k < e; k++) if (tokens[k].t !== "str") return undefined;
    return /^[a-zA-Z]*[bB]/.test(b.text.slice(first.from, first.from + 3)) ? "bytes" : "str";
  }
  if (e - s === 1 || (e - s === 2 && isOp(first, "-"))) {
    const last = tokens[e - 1];
    if (last.t === "num") return /[jJ]$/.test(last.v) ? "complex" : /^0[xob]/i.test(last.v) || !/[.eE]/.test(last.v) ? "int" : "float";
    if (e - s === 1 && (first.v === "True" || first.v === "False")) return "bool";
    return undefined;
  }
  if (first.t === "op" && (first.v === "[" || first.v === "{" || first.v === "(") && b.pairs.get(s) === e - 1) {
    if (first.v === "[") return "list";
    if (first.v === "{") {
      if (e - s === 2 || findOp(tokens, s + 1, e - 1, first.depth + 1, ":") >= 0) return "dict";
      return isOp(tokens[s + 1], "**") ? "dict" : "set";
    }
    if (e - s === 2 || findOp(tokens, s + 1, e - 1, first.depth + 1, ",") >= 0) return "tuple";
    return literalType(b, s + 1, e - 1);
  }
  return undefined;
}

/**
 * Assignment-like targets in [s, e): names (possibly starred, nested in
 * tuples or lists) and attribute targets "obj.name".
 */
function parseTargets(
  b: Build,
  s: number,
  e: number,
  depth: number,
  path: number[],
  push: (name: PyToken, unpack: number[], star: boolean) => void,
  pushAttr?: (owner: PyToken, name: PyToken, unpack: number[]) => void,
): void {
  const { tokens } = b;
  const parts = splitAt(tokens, s, e, depth);
  const tuple = parts.length > 1 || isOp(tokens[e - 1], ",");
  parts.forEach(([from, to], index) => {
    const where = tuple ? [...path, index] : path;
    let a = from;
    const star = isOp(tokens[a], "*");
    if (star) a++;
    const head = tokens[a];
    if ((isOp(head, "(") || isOp(head, "[")) && b.pairs.get(a) === to - 1) {
      parseTargets(b, a + 1, to - 1, depth + 1, where, push, pushAttr);
    } else if (to - a === 1 && head.t === "name" && !PY_KEYWORDS.has(head.v)) {
      push(head, where, star);
    } else if (to - a === 3 && isName(head) && isOp(tokens[a + 1], ".") && isName(tokens[a + 2])) {
      pushAttr?.(head, tokens[a + 2], where);
    }
  });
}

/** Parameters in [s, e) at depth: def (inside the parens) or lambda (before the colon). */
function parseParams(b: Build, s: number, e: number, depth: number, scope: PyScope, lambda: boolean): PyBinding[] {
  const { tokens } = b;
  const params: PyBinding[] = [];
  for (const [from, to] of splitAt(tokens, s, e, depth)) {
    let a = from;
    let star: "*" | "**" | undefined;
    if (isOp(tokens[a], "*") || isOp(tokens[a], "**")) {
      star = tokens[a].v as "*" | "**";
      a++;
    }
    const name = tokens[a];
    if (!isName(name) || a >= to) continue;
    const eq = findOp(tokens, a + 1, to, depth, "=");
    const colon = lambda ? -1 : findOp(tokens, a + 1, eq < 0 ? to : eq, depth, ":");
    const annotation = colon >= 0 ? src(b, colon + 1, eq < 0 ? to : eq) : undefined;
    const extra: Partial<PyBinding> = {};
    if (star) {
      extra.star = star;
      if (star === "*") extra.typeExpr = annotation ? "tuple[" + annotation + ", ...]" : "tuple";
      else extra.typeExpr = annotation ? "dict[str, " + annotation + "]" : "dict";
    } else if (annotation) {
      extra.typeExpr = annotation;
    }
    if (eq >= 0) {
      extra.defaultExpr = src(b, eq + 1, to, 80);
      if (!extra.typeExpr) extra.typeExpr = literalType(b, eq + 1, to);
    }
    if (!extra.typeExpr) delete extra.typeExpr;
    params.push(bind(b, scope, name, "param", extra));
  }
  return params;
}

/** The docstring of a body whose first logical line is lines[index]. */
function docAt(b: Build, index: number, headerIndent: number): string | undefined {
  const line = b.lines[index];
  if (!line || line.indent <= headerIndent) return undefined;
  for (let k = line.start; k < line.end; k++) if (b.tokens[k].t !== "str") return undefined;
  if (line.end - line.start !== 1) return undefined;
  const token = b.tokens[line.start];
  const value = literalText(b.text.slice(token.from, token.to));
  if (value === null) return undefined;
  const doc = cleanDocstring(value);
  return doc.length > 0 ? doc : undefined;
}

const IMPLICIT_CLASSMETHODS = new Set(["__new__", "__init_subclass__", "__class_getitem__"]);

function parseDef(b: Build, index: number, s: number, scope: PyScope, decorators: string[]): PyScope | null {
  const { tokens } = b;
  const line = b.lines[index];
  const at = isName(tokens[s], "async") ? s + 1 : s;
  const name = tokens[at + 1];
  if (!isName(name)) return null;
  // PEP 695 type parameters (def f[T](x: T)) come before the parameter list.
  const open = isOp(tokens[at + 2], "[") ? (b.pairs.get(at + 2) ?? line.end) + 1 : at + 2;
  const close = isOp(tokens[open], "(") ? (b.pairs.get(open) ?? line.end) : -1;
  const after = close >= 0 ? close + 1 : at + 2;
  let colon = findOp(tokens, after, line.end, 0, ":");
  if (colon < 0) colon = line.end;
  const arrow = findOp(tokens, after, colon, 0, "->");
  const headerTo = colon < line.end ? tokens[colon].to : line.to;
  const fn = newScope(b, "function", scope, tokens[s].from, { name: name.v, headerTo, indent: line.indent });
  const extra: Partial<PyBinding> = {
    signature: clip(collapse(b.code.slice(tokens[s].from, colon < line.end ? tokens[colon].from : line.to)), 300),
    scope: fn,
  };
  if (arrow >= 0) extra.returns = src(b, arrow + 1, colon);
  const doc = docAt(b, index + 1, line.indent);
  if (doc) extra.doc = doc;
  if (decorators.length > 0) extra.decorators = decorators;
  fn.binding = bind(b, scope, name, "function", extra);
  if (scope.kind === "class") fn.methodOf = scope;
  const params = close >= 0 ? parseParams(b, open + 1, close, tokens[open].depth + 1, fn, false) : [];
  const first = params[0];
  if (fn.methodOf && first && !first.star && !decorators.includes("staticmethod")) {
    first.ofClass = fn.methodOf;
    if (decorators.includes("classmethod") || IMPLICIT_CLASSMETHODS.has(name.v)) first.isClassRef = true;
  }
  return fn;
}

function parseClass(b: Build, index: number, s: number, scope: PyScope, decorators: string[]): PyScope | null {
  const { tokens } = b;
  const line = b.lines[index];
  const name = tokens[s + 1];
  if (!isName(name)) return null;
  const bases: string[] = [];
  // PEP 695 type parameters (class C[T](Base)) come before the bases.
  const open = isOp(tokens[s + 2], "[") ? (b.pairs.get(s + 2) ?? line.end) + 1 : s + 2;
  let after = open;
  if (isOp(tokens[open], "(")) {
    const close = b.pairs.get(open) ?? line.end;
    for (const [from, to] of splitAt(tokens, open + 1, close, tokens[open].depth + 1)) {
      // Keyword arguments (metaclass=...) and unpacked bases are not bases.
      if (isOp(tokens[from + 1], "=") || isOp(tokens[from], "*") || isOp(tokens[from], "**")) continue;
      bases.push(src(b, from, to, 120));
    }
    after = close + 1;
  }
  let colon = findOp(tokens, after, line.end, 0, ":");
  if (colon < 0) colon = line.end;
  const headerTo = colon < line.end ? tokens[colon].to : line.to;
  const cls = newScope(b, "class", scope, tokens[s].from, { name: name.v, headerTo, indent: line.indent, bases, attrs: [] });
  const extra: Partial<PyBinding> = {
    signature: clip(collapse(b.code.slice(tokens[s].from, colon < line.end ? tokens[colon].from : line.to)), 300),
    scope: cls,
  };
  const doc = docAt(b, index + 1, line.indent);
  if (doc) extra.doc = doc;
  if (decorators.length > 0) extra.decorators = decorators;
  cls.binding = bind(b, scope, name, "class", extra);
  return cls;
}

function importSpec(b: Build, base: Omit<PyImportSpec, "line" | "column">): PyImportSpec {
  const { line, column } = pyPositionAt(b.starts, base.offset);
  return { ...base, line, column };
}

/** Dotted name tokens starting at k: segments and the index after them. */
function dotted(tokens: PyToken[], k: number, end: number): { segments: PyImportSpec["segments"]; next: number } {
  const segments: PyImportSpec["segments"] = [];
  while (k < end && isName(tokens[k]) && !PY_KEYWORDS.has(tokens[k].v)) {
    segments.push({ name: tokens[k].v, from: tokens[k].from, to: tokens[k].to });
    if (!isOp(tokens[k + 1], ".")) return { segments, next: k + 1 };
    k += 2;
  }
  return { segments, next: k };
}

function parseImport(b: Build, s: number, e: number, scope: PyScope, line: PyLine): void {
  const { tokens } = b;
  const range = { from: line.from, to: line.to };
  if (isName(tokens[s], "import")) {
    for (const [from, to] of splitAt(tokens, s + 1, e, 0)) {
      const { segments, next } = dotted(tokens, from, to);
      if (segments.length === 0) continue;
      const aliasTok = isName(tokens[next], "as") && isName(tokens[next + 1]) ? tokens[next + 1] : undefined;
      const boundTok = aliasTok ?? tokens[from];
      const spec = importSpec(b, {
        kind: "import",
        module: segments.map((segment) => segment.name).join("."),
        level: 0,
        bound: boundTok.v,
        offset: boundTok.from,
        segments,
        ...range,
      });
      if (aliasTok) {
        spec.alias = aliasTok.v;
        spec.aliasFrom = aliasTok.from;
      }
      b.imports.push(spec);
      bind(b, scope, boundTok, "import", { import: spec });
    }
    return;
  }
  // from [.]*module import names
  let k = s + 1;
  let level = 0;
  while (isOp(tokens[k], ".") || isOp(tokens[k], "...")) level += tokens[k++].v.length;
  const { segments, next } = dotted(tokens, k, e);
  if (!isName(tokens[next], "import")) return;
  let a = next + 1;
  let z = e;
  let depth = 0;
  if (isOp(tokens[a], "(")) {
    depth = tokens[a].depth + 1;
    z = b.pairs.get(a) ?? e;
    a++;
  }
  const module = segments.map((segment) => segment.name).join(".");
  for (const [from, to] of splitAt(tokens, a, z, depth)) {
    const nameTok = tokens[from];
    if (isOp(nameTok, "*")) {
      b.imports.push(importSpec(b, { kind: "from", module, level, name: "*", bound: "", offset: nameTok.from, nameFrom: nameTok.from, segments, ...range }));
      continue;
    }
    if (!isName(nameTok)) continue;
    const aliasTok = isName(tokens[from + 1], "as") && from + 2 < to && isName(tokens[from + 2]) ? tokens[from + 2] : undefined;
    const boundTok = aliasTok ?? nameTok;
    const spec = importSpec(b, {
      kind: "from",
      module,
      level,
      name: nameTok.v,
      bound: boundTok.v,
      offset: boundTok.from,
      nameFrom: nameTok.from,
      segments,
      ...range,
    });
    if (aliasTok) {
      spec.alias = aliasTok.v;
      spec.aliasFrom = aliasTok.from;
    }
    b.imports.push(spec);
    bind(b, scope, boundTok, "import", { import: spec });
  }
}

/** Value-side metadata for targets bound from tokens [s, e). */
function valueInfo(b: Build, s: number, e: number, role: PyBinding["role"]): Partial<PyBinding> {
  if (e <= s) return {};
  return { initExpr: src(b, s, e), role, valueFrom: b.tokens[s].from, valueTo: b.tokens[e - 1].to };
}

function bindTargets(
  b: Build,
  s: number,
  e: number,
  depth: number,
  scope: PyScope,
  kind: PyBindingKind,
  value: Partial<PyBinding>,
  type?: string,
): void {
  parseTargets(
    b,
    s,
    e,
    depth,
    [],
    (name, unpack, star) => {
      const extra: Partial<PyBinding> = { ...value };
      if (unpack.length > 0) extra.unpack = unpack;
      if (star) extra.star = "*";
      if (type && unpack.length === 0 && !star) extra.typeExpr = type;
      else if (star) extra.typeExpr = "list";
      bind(b, scope, name, kind, extra);
    },
    (owner, name, unpack) => {
      const extra: Partial<PyBinding> = { ...value };
      if (unpack.length > 0) extra.unpack = unpack;
      if (type && unpack.length === 0) extra.typeExpr = type;
      b.attrs.push({ owner, name, extra });
    },
  );
}

/** for targets in iterable: (also "async for"). */
function parseFor(b: Build, s: number, e: number, scope: PyScope, depth: number, kind: PyBindingKind): number {
  const { tokens } = b;
  let inAt = -1;
  for (let k = s + 1; k < e; k++) {
    if (isName(tokens[k], "in") && tokens[k].depth === depth) {
      inAt = k;
      break;
    }
  }
  if (inAt < 0) return e;
  let end = e;
  for (let k = inAt + 1; k < e; k++) {
    const token = tokens[k];
    if (token.depth !== depth) continue;
    if ((token.t === "name" && (token.v === "for" || token.v === "if" || token.v === "async")) || isOp(token, ":")) {
      end = k;
      break;
    }
  }
  bindTargets(b, s + 1, inAt, depth, scope, kind, valueInfo(b, inAt + 1, end, "iter"));
  return end;
}

function parseWith(b: Build, s: number, e: number, scope: PyScope): void {
  const { tokens } = b;
  let a = s + 1;
  let z = findOp(tokens, a, e, 0, ":");
  if (z < 0) z = e;
  let depth = 0;
  // with (a as b, c as d): the parenthesized form of Python 3.10.
  if (isOp(tokens[a], "(") && b.pairs.get(a) === z - 1 && findAs(tokens, a + 1, z - 1, tokens[a].depth + 1) >= 0) {
    depth = tokens[a].depth + 1;
    a++;
    z--;
  }
  for (const [from, to] of splitAt(tokens, a, z, depth)) {
    const as = findAs(tokens, from, to, depth);
    if (as < 0) continue;
    bindTargets(b, as + 1, to, depth, scope, "with", valueInfo(b, from, as, "enter"));
  }
}

function findAs(tokens: PyToken[], s: number, e: number, depth: number): number {
  for (let k = s; k < e; k++) if (isName(tokens[k], "as") && tokens[k].depth === depth) return k;
  return -1;
}

function parseExcept(b: Build, s: number, e: number, scope: PyScope): void {
  const { tokens } = b;
  const start = isOp(tokens[s + 1], "*") ? s + 2 : s + 1;
  const as = findAs(tokens, start, e, 0);
  if (as < 0 || !isName(tokens[as + 1])) return;
  const type = src(b, start, as, 120);
  const extra: Partial<PyBinding> = {};
  // except (A, B) as e: the first type is the best guess.
  const types = type.replace(/^\((.*)\)$/, "$1").split(",").map((part) => part.trim()).filter(Boolean);
  if (types.length > 0) extra.typeExpr = types.length === 1 ? types[0] : "Union[" + types.join(", ") + "]";
  bind(b, scope, tokens[as + 1], "except", extra);
}

const PATTERN_WORDS = new Set(["as", "if", "or", "and", "not", "None", "True", "False", "_", "in", "is"]);

/** Capture names of a match-case pattern (basic forms). */
function parseCase(b: Build, s: number, e: number, scope: PyScope): void {
  const { tokens } = b;
  let end = findOp(tokens, s + 1, e, 0, ":");
  if (end < 0) end = e;
  for (let k = s + 1; k < end; k++) {
    const token = tokens[k];
    if (token.t !== "name") continue;
    if (token.v === "if" && token.depth === 0) break;
    if (PATTERN_WORDS.has(token.v)) continue;
    const next = tokens[k + 1];
    const prev = tokens[k - 1];
    // Class patterns Point(...), value patterns Color.RED, keyword names x=...
    if (isOp(next, "(") || isOp(next, ".") || isOp(next, "=") || isOp(prev, ".")) continue;
    const extra: Partial<PyBinding> = {};
    // "Point() as p": the capture has the class type.
    if (isName(prev, "as") && isOp(tokens[k - 2], ")")) {
      let open = k - 2;
      while (open > s && b.pairs.get(open) !== k - 2) open--;
      if (isName(tokens[open - 1])) extra.typeExpr = tokens[open - 1].v;
    }
    bind(b, scope, token, "match", extra);
  }
}

function parseNames(b: Build, s: number, e: number, into: string[]): void {
  for (let k = s; k < e; k++) if (isName(b.tokens[k])) into.push(b.tokens[k].v);
}

/** Assignment statements: a = b = value, x: T = value, a, *b = value. */
function parseAssignment(b: Build, s: number, e: number, scope: PyScope): void {
  const { tokens } = b;
  const eqs: number[] = [];
  let colon = -1;
  for (let k = s; k < e; k++) {
    const token = tokens[k];
    if (token.depth !== 0 || token.t === "str") continue;
    // Default values and colons after a lambda belong to it.
    if (isName(token, "lambda")) break;
    if (isOp(token, "=")) eqs.push(k);
    else if (isOp(token, ":") && colon < 0 && eqs.length === 0) colon = k;
  }
  if (colon > s) {
    const annEnd = eqs[0] ?? e;
    const value = eqs.length > 0 ? valueInfo(b, eqs[0] + 1, e, "value") : {};
    bindTargets(b, s, colon, 0, scope, "var", value, src(b, colon + 1, annEnd));
    return;
  }
  if (eqs.length === 0) return;
  const last = eqs[eqs.length - 1];
  const value = valueInfo(b, last + 1, e, "value");
  const type = literalType(b, last + 1, e);
  let from = s;
  for (const eq of eqs) {
    bindTargets(b, from, eq, 0, scope, "var", value, type);
    from = eq + 1;
  }
}

/** End token (exclusive) of an expression starting at k inside depth. */
function exprEnd(tokens: PyToken[], k: number, e: number, depth: number): number {
  for (let j = k; j < e; j++) {
    const token = tokens[j];
    // A closer at depth belongs to a nested bracket; the enclosing one sits lower.
    if (token.depth < depth || (token.depth === depth && isOp(token, ","))) {
      return j;
    }
  }
  return e;
}

/** Lambdas, comprehensions and walrus targets inside the tokens of one line. */
function scanExpressions(b: Build, s: number, e: number, block: PyScope): void {
  const { tokens } = b;
  const open: { scope: PyScope; end: number }[] = [];
  for (let k = s; k < e; k++) {
    while (open.length > 0 && k >= open[open.length - 1].end) open.pop();
    const current = open.length > 0 ? open[open.length - 1].scope : block;
    const token = tokens[k];
    if (token.t === "op" && OPENERS.has(token.v)) {
      const close = Math.min(b.pairs.get(k) ?? e, e);
      const inner = token.depth + 1;
      let firstFor = -1;
      for (let j = k + 1; j < close; j++) {
        if (tokens[j].depth === inner && isName(tokens[j], "for")) {
          firstFor = j;
          break;
        }
      }
      if (firstFor < 0) continue;
      const to = close < tokens.length ? tokens[close].to : b.text.length;
      const scope = newScope(b, "comprehension", current, token.from);
      scope.to = to;
      for (let j = firstFor; j < close; j++) {
        if (tokens[j].depth === inner && isName(tokens[j], "for")) j = parseFor(b, j, close, scope, inner, "comprehension") - 1;
      }
      open.push({ scope, end: close + 1 });
    } else if (isName(token, "lambda")) {
      const colon = findOp(tokens, k + 1, e, token.depth, ":");
      if (colon < 0) continue;
      const end = exprEnd(tokens, colon + 1, e, token.depth);
      const scope = newScope(b, "lambda", current, token.from);
      scope.to = end < e ? tokens[end].from : tokens[e - 1].to;
      parseParams(b, k + 1, colon, token.depth, scope, true);
      open.push({ scope, end });
    } else if (isOp(token, ":=") && isName(tokens[k - 1])) {
      // PEP 572: the target binds in the nearest enclosing non-comprehension scope.
      let target = current;
      while (target.kind === "comprehension" && target.parent) target = target.parent;
      const end = exprEnd(tokens, k + 1, e, token.depth);
      bind(b, target, tokens[k - 1], "walrus", { ...valueInfo(b, k + 1, end, "value"), typeExpr: literalType(b, k + 1, end) });
      if (target.bindings[target.bindings.length - 1].typeExpr === undefined) delete target.bindings[target.bindings.length - 1].typeExpr;
    }
  }
}

function decoratorName(b: Build, s: number, e: number): string {
  const { segments } = dotted(b.tokens, s + 1, e);
  return segments.map((segment) => segment.name).join(".");
}

function buildAnalysis(text: string): PyAnalysis {
  const lexed = lex(text);
  const starts = pyLineStarts(text);
  const b: Build = { ...lexed, text, starts, scopes: [], imports: [], attrs: [] };
  const { tokens, lines } = b;
  const module: PyScope = {
    kind: "module",
    name: "",
    from: 0,
    to: text.length,
    headerTo: 0,
    indent: -1,
    parent: null,
    children: [],
    bindings: [],
    globals: [],
    nonlocals: [],
  };
  b.scopes.push(module);
  const blocks: PyScope[] = [module];
  let decorators: string[] = [];
  let previousTo = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    while (blocks.length > 1 && line.indent <= blocks[blocks.length - 1].indent) {
      blocks.pop()!.to = previousTo;
    }
    previousTo = line.to;
    const scope = blocks[blocks.length - 1];
    const s = line.start;
    const e = line.end;
    const head = tokens[s];
    scanExpressions(b, s, e, scope);
    if (isOp(head, "@")) {
      decorators.push(decoratorName(b, s, e));
      continue;
    }
    const keyword = head.t === "name" ? head.v : "";
    const second = tokens[s + 1];
    if (keyword === "def" || (keyword === "async" && isName(second, "def"))) {
      const fn = parseDef(b, index, s, scope, decorators);
      if (fn) blocks.push(fn);
    } else if (keyword === "class") {
      const cls = parseClass(b, index, s, scope, decorators);
      if (cls) blocks.push(cls);
    } else if (keyword === "import" || (keyword === "from" && e - s > 2 && findName(tokens, s, e, "import") > 0)) {
      parseImport(b, s, e, scope, line);
    } else if (keyword === "global") {
      parseNames(b, s + 1, e, scope.globals);
    } else if (keyword === "nonlocal") {
      parseNames(b, s + 1, e, scope.nonlocals);
    } else if (keyword === "for" || (keyword === "async" && isName(second, "for"))) {
      parseFor(b, keyword === "for" ? s : s + 1, e, scope, 0, "for");
    } else if (keyword === "with" || (keyword === "async" && isName(second, "with"))) {
      parseWith(b, keyword === "with" ? s : s + 1, e, scope);
    } else if (keyword === "except") {
      parseExcept(b, s, e, scope);
    } else if (keyword === "case" && isOp(tokens[e - 1], ":") && !isOp(second, "=") && !isOp(second, ".")) {
      parseCase(b, s, e, scope);
    } else if (
      // Soft keywords are ordinary names outside a header: match = re.match(...).
      ((keyword === "match" || keyword === "case") && !isOp(tokens[e - 1], ":")) ||
      (!COMPOUND.has(keyword) && !STATEMENT_WORDS.has(keyword))
    ) {
      parseAssignment(b, s, e, scope);
    }
    decorators = [];
  }
  while (blocks.length > 1) blocks.pop()!.to = Math.max(previousTo, text.length);
  attachAttributes(b);
  b.scopes.sort((x, y) => x.from - y.from || (x.kind === "module" ? -1 : y.kind === "module" ? 1 : 0));
  const analysis: PyAnalysis = {
    text,
    blank: lexed.blank,
    code: lexed.code,
    tokens,
    pairs: lexed.pairs,
    lines,
    module,
    scopes: b.scopes,
    imports: b.imports,
    lineStarts: starts,
  };
  const doc = docAt(b, 0, -1);
  if (doc) analysis.doc = doc;
  return analysis;
}

const STATEMENT_WORDS = new Set(["return", "raise", "del", "assert", "pass", "break", "continue", "yield", "await"]);

function findName(tokens: PyToken[], s: number, e: number, value: string): number {
  for (let k = s; k < e; k++) if (isName(tokens[k], value) && tokens[k].depth === 0) return k;
  return -1;
}

/** Self attributes (self.x = ... in methods) become class attributes. */
function attachAttributes(b: Build): void {
  const root = b.scopes[0];
  for (const pending of b.attrs) {
    const owner = lookupBinding(root, pending.owner.v, pending.owner.from);
    const cls = owner?.kind === "param" ? owner.ofClass : undefined;
    if (!cls?.attrs) continue;
    const { line, column } = pyPositionAt(b.starts, pending.name.from);
    cls.attrs.push({ ...pending.extra, name: pending.name.v, kind: "attribute", offset: pending.name.from, line, column });
  }
}

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

function hasHeader(scope: PyScope): boolean {
  return scope.kind === "function" || scope.kind === "class";
}

function scopeIn(root: PyScope, offset: number): PyScope {
  let scope = root;
  for (;;) {
    let next: PyScope | null = null;
    for (const child of scope.children) {
      if (offset < child.from || offset >= child.to) continue;
      // Parameters' defaults and annotations, bases and decorators are
      // evaluated in the enclosing scope.
      if (hasHeader(child) && offset < child.headerTo) continue;
      next = child;
      break;
    }
    if (!next) return scope;
    scope = next;
  }
}

function pick(scope: PyScope, name: string, offset: number): PyBinding | null {
  let first: PyBinding | null = null;
  let before: PyBinding | null = null;
  for (const binding of scope.bindings) {
    if (binding.name !== name) continue;
    // "x = x + 1": the right-hand side refers to the previous x.
    if (binding.valueFrom !== undefined && offset >= binding.valueFrom && offset < (binding.valueTo ?? 0)) continue;
    first ??= binding;
    if (binding.offset <= offset) before = binding;
  }
  return before ?? first;
}

function lookupBinding(root: PyScope, name: string, offset: number): PyBinding | null {
  const innermost = scopeIn(root, offset);
  let scope: PyScope | null = innermost;
  while (scope) {
    // Class bodies are not enclosing scopes for the functions inside them.
    if (scope.kind === "class" && scope !== innermost) {
      scope = scope.parent;
      continue;
    }
    if (scope.globals.includes(name)) return pick(root, name, offset);
    if (!scope.nonlocals.includes(name)) {
      const found = pick(scope, name, offset);
      if (found) return found;
    }
    scope = scope.parent;
  }
  return null;
}

const analysisCache: { text: string | null; value: PyAnalysis | null } = { text: null, value: null };

/** Analysis of a text, memoized for the last text (hovers repeat on one document). */
export function analyzePy(text: string): PyAnalysis {
  if (analysisCache.text === text && analysisCache.value) return analysisCache.value;
  const value = buildAnalysis(text);
  analysisCache.text = text;
  analysisCache.value = value;
  return value;
}

/** The innermost scope whose body contains offset. */
export function pyScopeAt(analysis: PyAnalysis, offset: number): PyScope {
  return scopeIn(analysis.module, offset);
}

/** The binding a bare name at offset refers to, by Python's scoping rules. */
export function findPyBinding(analysis: PyAnalysis, name: string, offset: number): PyBinding | null {
  return pyBindingAt(analysis, offset) ?? lookupBinding(analysis.module, name, offset);
}

/** The binding a name used at offset refers to, ignoring declarations at offset itself. */
export function lookupPyName(analysis: PyAnalysis, name: string, offset: number): PyBinding | null {
  return lookupBinding(analysis.module, name, offset);
}

/** The binding (or self attribute) declared exactly at offset. */
export function pyBindingAt(analysis: PyAnalysis, offset: number): PyBinding | null {
  for (const scope of analysis.scopes) {
    if (offset < scope.from || offset >= Math.max(scope.to, scope.from + 1)) continue;
    for (const binding of scope.bindings) if (binding.offset === offset) return binding;
    for (const attr of scope.attrs ?? []) if (attr.offset === offset) return attr;
  }
  return null;
}

/** Enclosing class context: the class and the method (if any) around offset. */
export function enclosingPyClass(analysis: PyAnalysis, offset: number): { cls: PyScope; method: PyScope | null } | null {
  for (let scope: PyScope | null = pyScopeAt(analysis, offset); scope; scope = scope.parent) {
    if (scope.kind === "class") return { cls: scope, method: null };
    if (scope.kind === "function" && scope.methodOf) return { cls: scope.methodOf, method: scope };
  }
  return null;
}

/** Module-level bindings named name (def, class, assignment, import). */
export function pyTopLevel(analysis: PyAnalysis, name: string): PyBinding[] {
  return analysis.module.bindings.filter((binding) => binding.name === name);
}

/** Members of a class scope named name: body bindings first, then self attributes. */
export function pyClassMembers(cls: PyScope, name: string): PyBinding[] {
  return [...cls.bindings.filter((binding) => binding.name === name), ...(cls.attrs ?? []).filter((attr) => attr.name === name)];
}

export function parsePyImports(text: string): PyImportSpec[] {
  return analyzePy(text).imports;
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

function tokenIndexAt(tokens: PyToken[], from: number): number {
  let low = 0;
  let high = tokens.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (tokens[mid].from === from) return mid;
    if (tokens[mid].from < from) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

function openOf(analysis: PyAnalysis, close: number): number {
  for (let j = close - 1; j >= 0; j--) {
    if (analysis.pairs.get(j) === close) return j;
    if (close - j > 4000) break;
  }
  return -1;
}

/**
 * Start token of the attribute/call chain ending at token end (inclusive),
 * and whether it contains anything but plain names.
 */
function chainStart(analysis: PyAnalysis, end: number): { start: number; complex: boolean } {
  const { tokens } = analysis;
  let k = end;
  let complex = false;
  // The chain element ending at k: a name, a call/subscript/parenthesis, or a literal.
  const element = (): boolean => {
    for (;;) {
      const token = tokens[k];
      if (!token) return false;
      if (token.t === "name") return !PY_KEYWORDS.has(token.v) || token.v === "None" || token.v === "True" || token.v === "False";
      if (token.t === "str" || token.t === "num") {
        complex = true;
        // Implicitly concatenated literals.
        while (tokens[k - 1]?.t === "str" && token.t === "str") k--;
        return true;
      }
      if (token.t === "op" && CLOSERS.has(token.v)) {
        const open = openOf(analysis, k);
        if (open < 0) return false;
        complex = true;
        k = open;
        const before = tokens[k - 1];
        // A call or subscript: its callee belongs to the chain.
        if (before && (before.t === "name" ? !PY_KEYWORDS.has(before.v) : before.t === "op" && CLOSERS.has(before.v)) && tokens[k].v !== "{") {
          k--;
          continue;
        }
        if (before?.t === "str") {
          k--;
          continue;
        }
        return true;
      }
      return false;
    }
  };
  if (!element()) return { start: end + 1, complex };
  while (isOp(tokens[k - 1], ".")) {
    const keep = k;
    k -= 2;
    if (!element()) {
      k = keep;
      break;
    }
  }
  return { start: k, complex };
}

function lineOfToken(analysis: PyAnalysis, index: number): PyLine | undefined {
  const { lines } = analysis;
  let low = 0;
  let high = lines.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index < lines[mid].start) high = mid - 1;
    else if (index >= lines[mid].end) low = mid + 1;
    else return lines[mid];
  }
  return undefined;
}

function importRefAt(analysis: PyAnalysis, from: number): PyCursor["importRef"] {
  for (const spec of analysis.imports) {
    if (from < spec.from || from > spec.to) continue;
    const segment = spec.segments.findIndex((part) => part.from === from);
    if (segment >= 0) {
      const module = spec.segments.slice(0, segment + 1).map((part) => part.name).join(".");
      return { spec, module, level: spec.level };
    }
    if (spec.nameFrom === from || spec.aliasFrom === from) {
      if (spec.kind === "import") return { spec, module: spec.module, level: 0 };
      return { spec, module: spec.module, level: spec.level, name: spec.name };
    }
  }
  return undefined;
}

/** Cursor analysis for the identifier at offset, or null when there is none. */
export function pyCursorAt(text: string, offset: number): PyCursor | null {
  let from = Math.max(0, Math.min(offset, text.length));
  let to = from;
  while (from > 0 && NAME_PART.test(text[from - 1])) from--;
  while (to < text.length && NAME_PART.test(text[to])) to++;
  if (from === to || !NAME_START.test(text[from])) return null;
  const analysis = analyzePy(text);
  const { line, column } = pyPositionAt(analysis.lineStarts, from);
  const cursor: PyCursor = {
    name: text.slice(from, to),
    from,
    to,
    line,
    column,
    qualifier: [],
    complexQualifier: false,
    inCommentOrString: false,
    isCall: false,
    isDeclarationSite: false,
  };
  const { tokens } = analysis;
  const index = tokenIndexAt(tokens, from);
  if (index < 0 || tokens[index].t !== "name" || tokens[index].to !== to) {
    cursor.inCommentOrString = true;
    return cursor;
  }
  const token = tokens[index];
  const next = tokens[index + 1];
  cursor.isCall = isOp(next, "(");
  const logical = lineOfToken(analysis, index);
  const head = logical ? tokens[logical.start] : undefined;
  if (head && (isName(head, "import") || isName(head, "from"))) {
    cursor.importRef = importRefAt(analysis, from);
  }
  if (isOp(tokens[index - 1], ".") && !cursor.importRef) {
    const chain = chainStart(analysis, index - 2);
    if (chain.start <= index - 2) {
      const dot = tokens[index - 1];
      cursor.complexQualifier = chain.complex;
      cursor.qualifierExpr = clip(collapse(analysis.code.slice(tokens[chain.start].from, dot.from)));
      if (!chain.complex) {
        for (let k = chain.start; k < index - 1; k += 2) cursor.qualifier.push(tokens[k].v);
      }
    }
  }
  if (isOp(next, "=") && token.depth > 0 && cursor.qualifier.length === 0 && !cursor.complexQualifier) {
    const prev = tokens[index - 1];
    if (isOp(prev, "(") || isOp(prev, ",")) {
      for (let j = index - 1; j >= 0; j--) {
        const candidate = tokens[j];
        if (candidate.depth < token.depth - 1) break;
        if (candidate.depth !== token.depth - 1 || !isOp(candidate, "(") || (analysis.pairs.get(j) ?? Infinity) < index) continue;
        const callee = chainStart(analysis, j - 1);
        if (callee.start <= j - 1) cursor.keywordOf = clip(collapse(analysis.code.slice(tokens[callee.start].from, candidate.from)));
        break;
      }
    }
  }
  cursor.isDeclarationSite = pyBindingAt(analysis, from) !== null;
  return cursor;
}

// ---------------------------------------------------------------------------
// Type text helpers
// ---------------------------------------------------------------------------

/** Top-level comma-separated arguments of a type's brackets. */
export function splitTypeArgs(inner: string, sep = ","): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "[" || ch === "(" || ch === "{") depth++;
    else if (ch === "]" || ch === ")" || ch === "}") depth--;
    else if (ch === sep && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

/** "Name[args]" -> { base: "Name", args }; plain names have no args. */
export function pyGeneric(type: string): { base: string; args: string[] } {
  const match = /^([A-Za-z_][\w.]*)\s*\[([\s\S]*)\]$/.exec(type.trim());
  if (!match) return { base: type.trim(), args: [] };
  return { base: match[1], args: splitTypeArgs(match[2]) };
}

const NONE_TYPES = new Set(["None", "NoneType", "type(None)"]);
const WRAPPERS = new Set(["Optional", "Annotated", "ClassVar", "Final", "Required", "NotRequired", "ReadOnly", "InitVar"]);

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/**
 * The one useful type behind Optional[T], T | None, Union[T, None],
 * Annotated[T, ...], ClassVar[T], Final[T] and string annotations. Real
 * unions keep their first member: a guess, but the common reading.
 */
export function pyUnwrapType(type: string): string {
  let current = type.trim();
  for (let guard = 0; guard < 8; guard++) {
    const quoted = /^(['"])([\s\S]*)\1$/.exec(current);
    if (quoted) {
      current = quoted[2].trim();
      continue;
    }
    const union = splitTypeArgs(current, "|").filter((part) => !NONE_TYPES.has(part));
    if (union.length > 1 || (union.length === 1 && union[0] !== current)) {
      current = union[0] ?? current;
      continue;
    }
    const { base, args } = pyGeneric(current);
    const short = lastSegment(base);
    if (args.length > 0 && WRAPPERS.has(short)) {
      current = args[0];
      continue;
    }
    if (args.length > 0 && short === "Union") {
      current = args.find((arg) => !NONE_TYPES.has(arg)) ?? args[0];
      continue;
    }
    return current;
  }
  return current;
}

const ITERABLES = new Set([
  "list", "List", "set", "Set", "frozenset", "FrozenSet", "Sequence", "MutableSequence", "Iterable",
  "Iterator", "Collection", "AbstractSet", "MutableSet", "Generator", "AsyncIterator", "AsyncIterable",
  "AsyncGenerator", "Deque", "deque", "KeysView", "ValuesView", "Reversible", "Container",
]);
const MAPPINGS = new Set(["dict", "Dict", "Mapping", "MutableMapping", "DefaultDict", "defaultdict", "OrderedDict", "Counter", "ChainMap"]);

/** Element type of iterating over type ("list[T]" -> "T"), or null. */
export function pyElemType(type: string): string | null {
  const unwrapped = pyUnwrapType(type);
  if (unwrapped === "str") return "str";
  const { base, args } = pyGeneric(unwrapped);
  const short = lastSegment(base);
  if (args.length === 0) return null;
  if (ITERABLES.has(short) || MAPPINGS.has(short)) return args[0];
  if (short === "tuple" || short === "Tuple") return args[0] === "()" ? null : args[0];
  return null;
}

/** Element index of a tuple type: tuple[A, B] -> B for 1; tuple[T, ...] -> T. */
export function pyTupleElem(type: string, index: number): string | null {
  const { base, args } = pyGeneric(pyUnwrapType(type));
  const short = lastSegment(base);
  if (short !== "tuple" && short !== "Tuple") return null;
  if (args.length === 2 && args[1] === "...") return args[0];
  return args[index] ?? null;
}
