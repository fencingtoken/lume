import type { CodeSymbol, CodeSymbolKind } from "./types";
import {
  identCharLength,
  isAsciiDigit,
  newTokenArrays,
  pushToken,
  joinTokens,
  capDetail,
  symbolCollector,
  type TokenArrays,
} from "./shared";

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

export function extractPythonSymbols(text: string): CodeSymbol[] {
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
