// Python definition and hover resolution without a language server.
//
// Cursor and scope analysis (pyScope.ts) runs on the current, possibly
// unsaved text. Everything outside that text comes from the native module
// index through injected PyNavDeps: import resolution, per-module declaration
// queries (top-level or members of a class, following bases and re-exports)
// and "what does this name mean in that file". Types travel as annotation
// text together with the file that wrote them, because a name means
// different things in different modules. Values are inferred only from what a
// reader sees: annotations, return annotations, constructor calls and
// literals. When the receiver of an attribute cannot be typed, the resolver
// falls back to name-only candidates flagged as approximate.
import type { PyImportResolution, PyNameResolution, PySymbolHit } from "@/types";
import type { DefinitionLocation, DefinitionResult, HoverInfo } from "../provider/definitionProvider";
import {
  analyzePy,
  enclosingPyClass,
  findPyBinding,
  lookupPyName,
  pyClassMembers,
  pyCursorAt,
  pyElemType,
  pyGeneric,
  pyPositionAt,
  pyTupleElem,
  pyUnwrapType,
  splitTypeArgs,
  PY_KEYWORDS,
} from "./pyScope";
import type { PyAnalysis, PyBinding, PyCursor, PyImportSpec, PyScope } from "./pyScope";

export interface PyNavDeps {
  resolveImport(module: string, level: number, fromFile: string): Promise<PyImportResolution>;
  /** Top-level declarations of a module file or package dir, or members of owner. */
  findSymbols(path: string, name: string, options: { owner?: string }): Promise<PySymbolHit[]>;
  /** What a top-level name means inside a Python file on disk. */
  resolveName(name: string, fromFile: string): Promise<PyNameResolution>;
  /** Regex search over *.py files in the workspace roots (fallback only). */
  searchWorkspace(pattern: string): Promise<SearchRow[]>;
  /** Workspace roots, to decide whether a hit is external and to shorten labels. */
  workspaceRoots?: string[];
}

export interface PyNavRequest {
  path: string;
  text: string;
  offset: number;
}

export interface PyResolver {
  definition(request: PyNavRequest): Promise<DefinitionResult>;
  hover(request: PyNavRequest): Promise<HoverInfo | null>;
}

export interface PyResolverOptions {
  /** Lifetime of cached native lookups in milliseconds (default 30 s). */
  ttlMs?: number;
  /** Entries per cache before the oldest are dropped (default 400). */
  maxEntries?: number;
  now?: () => number;
}

type SearchRow = { path: string; line: number; column: number; preview: string; relPath: string };

const MAX_LOCATIONS = 20;
/** Bounds recursive inference through assignments, calls and bases. */
const MAX_DEPTH = 6;

/** Builtins worth a hover line; any other builtin name just has nothing to open. */
const BUILTIN_SIGNATURES: Record<string, string> = {
  abs: "abs(x, /)",
  all: "all(iterable, /) -> bool",
  any: "any(iterable, /) -> bool",
  bool: "class bool(x=False, /)",
  bytes: "class bytes(source=b'', encoding='utf-8', errors='strict')",
  callable: "callable(obj, /) -> bool",
  dict: "class dict(**kwargs)",
  dir: "dir([object]) -> list[str]",
  enumerate: "class enumerate(iterable, start=0)",
  filter: "class filter(function, iterable, /)",
  float: "class float(x=0, /)",
  frozenset: "class frozenset(iterable=(), /)",
  getattr: "getattr(object, name, default=..., /)",
  hasattr: "hasattr(obj, name, /) -> bool",
  int: "class int(x=0, /, base=10)",
  isinstance: "isinstance(obj, class_or_tuple, /) -> bool",
  issubclass: "issubclass(cls, class_or_tuple, /) -> bool",
  iter: "iter(iterable, /)",
  len: "len(obj, /) -> int",
  list: "class list(iterable=(), /)",
  map: "class map(function, iterable, /, *iterables)",
  max: "max(iterable, /, *, key=None, default=...)",
  min: "min(iterable, /, *, key=None, default=...)",
  next: "next(iterator, default=..., /)",
  object: "class object()",
  open: "open(file, mode='r', buffering=-1, encoding=None, errors=None, newline=None, closefd=True, opener=None)",
  print: "print(*values, sep=' ', end='\\n', file=None, flush=False) -> None",
  range: "class range(start, stop[, step], /)",
  repr: "repr(obj, /) -> str",
  reversed: "class reversed(sequence, /)",
  set: "class set(iterable=(), /)",
  setattr: "setattr(obj, name, value, /) -> None",
  sorted: "sorted(iterable, /, *, key=None, reverse=False) -> list",
  str: "class str(object='')",
  sum: "sum(iterable, /, start=0)",
  super: "class super(type, object_or_type=None, /)",
  tuple: "class tuple(iterable=(), /)",
  type: "class type(object, /)",
  zip: "class zip(*iterables, strict=False)",
};

const OTHER_BUILTINS = new Set([
  "ascii", "bin", "breakpoint", "bytearray", "chr", "classmethod", "compile", "complex", "delattr",
  "divmod", "eval", "exec", "format", "globals", "hash", "help", "hex", "id", "input", "locals",
  "memoryview", "oct", "ord", "pow", "property", "round", "slice", "staticmethod", "vars",
  "__import__", "__name__", "__file__", "__doc__", "NotImplemented", "Ellipsis", "Exception",
  "BaseException", "ValueError", "TypeError", "KeyError", "IndexError", "AttributeError",
  "RuntimeError", "StopIteration", "OSError", "IOError", "NotImplementedError", "ImportError",
  "FileNotFoundError", "PermissionError", "AssertionError", "ZeroDivisionError", "LookupError",
  "UnicodeDecodeError", "UnicodeEncodeError", "TimeoutError", "KeyboardInterrupt", "SystemExit",
  "DeprecationWarning", "UserWarning", "Warning", "ArithmeticError", "RecursionError",
]);

function isBuiltin(name: string): boolean {
  return name in BUILTIN_SIGNATURES || OTHER_BUILTINS.has(name);
}

// ---------------------------------------------------------------------------
// Paths, labels, caches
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

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

function rootFor(roots: string[], path: string): string | null {
  let best: string | null = null;
  for (const raw of roots) {
    const root = raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
    if ((path === root || path.startsWith(root + "/")) && (best === null || root.length > best.length)) best = root;
  }
  return best;
}

/** Top-level package of a file outside the workspace: ".../site-packages/requests/api.py" -> "requests". */
export function guessPyPackage(path: string): string {
  const match = /\/(?:site-packages|dist-packages|lib\/python\d+(?:\.\d+)*|typeshed\/stdlib)\/(.+)$/.exec(path);
  const rest = match ? match[1] : basename(path);
  return rest.split("/")[0].replace(/\.pyi?$/, "");
}

interface Memo<V> {
  get(key: string, load: () => Promise<V>): Promise<V>;
}

/**
 * Promise memo with a TTL and an insertion-order size bound. Concurrent
 * lookups share one native call; failed calls are forgotten so a command
 * missing from an older native build is retried later.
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

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** A type as written in some file; that file decides what its names mean. */
interface TypeRef {
  expr: string;
  file: string;
  /** Offset in the current text where it was written (scope-aware lookup). */
  at?: number;
}

/** A resolved module: a file, or a package directory. */
interface ModRef {
  module: string;
  level: number;
  /** File the import was written in (relative imports and submodules). */
  from: string;
  /** Path for symbol queries: the package dir or the module file. */
  target: string;
  /** File to open for the module itself. */
  entry: string;
  external: boolean;
}

/** A class declared in the current text (scope) or on disk (hit). */
interface ClassDecl {
  name: string;
  file: string;
  scope?: PyScope;
  hit?: PySymbolHit;
}

/** What an expression denotes while an attribute chain is evaluated. */
type Val =
  | { kind: "instance"; type: TypeRef }
  | { kind: "object"; cls: ClassDecl }
  | { kind: "class"; cls: ClassDecl }
  | { kind: "super"; cls: ClassDecl }
  | { kind: "module"; mod: ModRef }
  | { kind: "func"; name: string; returns?: TypeRef; owner?: ClassDecl };

/** A definition candidate whose value (for longer chains) is computed lazily. */
interface Member {
  location: DefinitionLocation;
  value: (depth: number) => Promise<Val | null>;
}

interface Shared {
  deps: PyNavDeps;
  roots: string[];
  imports: Memo<PyImportResolution | null>;
  symbols: Memo<PySymbolHit[]>;
  names: Memo<PyNameResolution | null>;
  searches: Memo<SearchRow[]>;
}

type Mode = "definition" | "hover";

interface Env {
  shared: Shared;
  req: PyNavRequest;
  analysis: PyAnalysis;
  mode: Mode;
}

// ---------------------------------------------------------------------------
// Native lookups (cached, never rejecting)
// ---------------------------------------------------------------------------

function isExternal(env: Env, path: string, hint?: boolean): boolean {
  const roots = env.shared.roots;
  return roots.length > 0 ? rootFor(roots, path) === null : (hint ?? false);
}

function toMod(env: Env, resolution: PyImportResolution | null, module: string, level: number, from: string): ModRef | null {
  const target = resolution?.dir ?? resolution?.path;
  if (!resolution || !target) return null;
  const entry = resolution.path ?? resolution.dir + "/__init__.py";
  return { module, level, from, target, entry, external: isExternal(env, entry, resolution.external) };
}

/** Resolution depends on the importing directory, not the file. */
function importMod(env: Env, module: string, level: number, from: string): Promise<ModRef | null> {
  const { shared } = env;
  const key = (level > 0 ? from : dirname(from)) + "\0" + level + "\0" + module;
  return shared.imports
    .get(key, () => shared.deps.resolveImport(module, level, from))
    .then((resolution) => toMod(env, resolution, module, level, from), () => null);
}

function findSymbols(env: Env, path: string, name: string, owner?: string): Promise<PySymbolHit[]> {
  const { shared } = env;
  const options: { owner?: string } = {};
  if (owner) options.owner = owner;
  return shared.symbols
    .get(path + "\0" + name + "\0" + (owner ?? ""), () => shared.deps.findSymbols(path, name, options))
    .then((hits) => (Array.isArray(hits) ? hits.filter((hit) => hit && typeof hit.path === "string") : []), () => []);
}

function resolveName(env: Env, name: string, file: string): Promise<PyNameResolution | null> {
  const { shared } = env;
  return shared.names
    .get(file + "\0" + name, () => shared.deps.resolveName(name, file))
    .then((result) => result ?? null, () => null);
}

function searchRows(env: Env, pattern: string): Promise<SearchRow[]> {
  const { shared } = env;
  return shared.searches
    .get(pattern, () => shared.deps.searchWorkspace(pattern))
    .then((rows) => (Array.isArray(rows) ? rows : []), () => []);
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

function detail(env: Env, path: string, line: number, external: boolean): string {
  if (external) return guessPyPackage(path) + " · " + basename(path) + ":" + line;
  const root = rootFor(env.shared.roots, path);
  const rel = root !== null && path.length > root.length + 1 ? path.slice(root.length + 1) : basename(path);
  return rel + ":" + line;
}

function hitKind(hit: PySymbolHit): string {
  if (hit.kind === "function" && hit.owner) return "method";
  return hit.kind;
}

function hitSignature(hit: PySymbolHit, name: string): string {
  const signature = hit.signature?.trim();
  if (signature) {
    // Attributes come back as "id: int"; say what they are.
    if (hit.kind === "attribute" || hit.kind === "variable") return (hit.kind === "attribute" ? "attribute " : "var ") + signature;
    return signature;
  }
  const preview = collapse(hit.preview ?? "").replace(/:\s*$/, "");
  return preview || hit.kind + " " + name;
}

function hitLocation(env: Env, hit: PySymbolHit, name: string, external?: boolean): DefinitionLocation {
  const ext = isExternal(env, hit.path, external);
  const location: DefinitionLocation = {
    path: hit.path,
    line: hit.line,
    column: hit.column,
    external: ext,
    kind: hitKind(hit),
    name,
    signature: hitSignature(hit, name),
    detail: detail(env, hit.path, hit.line, ext),
  };
  if (hit.doc) location.doc = hit.doc;
  return location;
}

/** A location in the current editor text. */
function textLocation(env: Env, offset: number, name: string, kind: string, signature?: string, doc?: string): DefinitionLocation {
  const { line, column } = pyPositionAt(env.analysis.lineStarts, offset);
  const location: DefinitionLocation = {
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

function moduleLocation(env: Env, mod: ModRef, name: string): DefinitionLocation {
  const label = mod.level > 0 ? ".".repeat(mod.level) + mod.module : mod.module;
  return {
    path: mod.entry,
    line: 1,
    column: 1,
    external: mod.external,
    kind: "module",
    name,
    signature: "module " + (label || name),
    detail: mod.external ? guessPyPackage(mod.entry) + " · " + basename(mod.entry) : detail(env, mod.entry, 1, false).replace(/:1$/, ""),
  };
}

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

type Step = { kind: "attr"; name: string } | { kind: "call"; args: string } | { kind: "index"; args: string };

type Head = { kind: "name"; name: string } | { kind: "literal"; type: string } | { kind: "paren"; inner: string };

/** Index of the bracket closing text[open], skipping string literals; -1 when unbalanced. */
function matchClose(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) return -1;
      i = close;
    } else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const STRING_HEAD = /^([rRbBuUfF]{0,2})(['"])/;

/**
 * A primary expression: a name, literal or parenthesized head followed by
 * attributes, calls and subscripts. Anything with operators is not followed.
 */
function parseChain(source: string): { head: Head; steps: Step[] } | null {
  let text = source.trim().replace(/^await\s+/, "");
  let pos = 0;
  let head: Head;
  const name = /^[A-Za-z_]\w*/.exec(text);
  const string = STRING_HEAD.exec(text);
  if (string) {
    let end = pos + string[0].length;
    const quote = string[2];
    while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
    pos = end + 1;
    head = { kind: "literal", type: /[bB]/.test(string[1]) ? "bytes" : "str" };
  } else if (name && !PY_KEYWORDS.has(name[0])) {
    head = { kind: "name", name: name[0] };
    pos = name[0].length;
  } else if (/^\d/.test(text)) {
    const number = /^[\d_]*(\.\d*)?([eE][+-]?\d+)?[jJ]?/.exec(text)![0];
    head = { kind: "literal", type: /[jJ]$/.test(number) ? "complex" : /[.eE]/.test(number) ? "float" : "int" };
    pos = number.length;
  } else if (text[0] === "[" || text[0] === "{" || text[0] === "(") {
    const close = matchClose(text, 0);
    if (close < 0) return null;
    const inner = text.slice(1, close).trim();
    if (text[0] === "[") head = { kind: "literal", type: "list" };
    else if (text[0] === "{") head = { kind: "literal", type: inner === "" || /^[^,]*:/.test(inner) || inner.startsWith("**") ? "dict" : "set" };
    else head = splitTypeArgs(inner).length === 1 && !/,\s*$/.test(inner) ? { kind: "paren", inner } : { kind: "literal", type: "tuple" };
    pos = close + 1;
  } else {
    return null;
  }
  const steps: Step[] = [];
  text = text.slice(0, 400);
  while (pos < text.length) {
    while (text[pos] === " ") pos++;
    const ch = text[pos];
    if (ch === ".") {
      const attr = /^\.\s*([A-Za-z_]\w*)/.exec(text.slice(pos));
      if (!attr) return null;
      steps.push({ kind: "attr", name: attr[1] });
      pos += attr[0].length;
    } else if (ch === "(" || ch === "[") {
      const close = matchClose(text, pos);
      if (close < 0) return null;
      const args = text.slice(pos + 1, close);
      steps.push(ch === "(" ? { kind: "call", args } : { kind: "index", args });
      pos = close + 1;
    } else if (pos >= text.length) {
      break;
    } else {
      return null;
    }
  }
  return { head, steps };
}

/** Positional argument texts of a call. */
function callArgs(args: string): string[] {
  return splitTypeArgs(args).filter((arg) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(arg) && !arg.startsWith("*"));
}

const BUILTIN_TYPES = new Set([
  "str", "int", "float", "complex", "bool", "bytes", "bytearray", "list", "dict", "set", "frozenset",
  "tuple", "object", "type", "None", "Any", "List", "Dict", "Set", "FrozenSet", "Tuple", "Sequence",
  "Mapping", "MutableMapping", "MutableSequence", "Iterable", "Iterator", "Generator", "Callable",
  "Collection", "Optional", "Union", "Literal", "TypeVar", "Awaitable", "Coroutine", "AsyncIterator",
  "AsyncIterable", "AsyncGenerator", "DefaultDict", "OrderedDict", "Counter", "Deque", "deque",
  "defaultdict", "memoryview", "range", "slice",
]);

// ---------------------------------------------------------------------------
// Names, types and classes
// ---------------------------------------------------------------------------

function isCurrent(env: Env, file: string): boolean {
  return file === env.req.path;
}

function localClass(env: Env, scope: PyScope): ClassDecl {
  return { name: scope.name, file: env.req.path, scope };
}

function hitVal(env: Env, hit: PySymbolHit, name: string, owner?: ClassDecl): Val | null {
  const type = hit.typeExpr ? { expr: hit.typeExpr, file: hit.path } : undefined;
  switch (hit.kind) {
    case "class":
      return { kind: "class", cls: { name, file: hit.path, hit } };
    case "function":
    case "method": {
      const val: Val = { kind: "func", name };
      if (type) val.returns = type;
      if (owner) val.owner = owner;
      return val;
    }
    default:
      return type ? { kind: "instance", type } : null;
  }
}

function resolutionVal(env: Env, resolution: PyNameResolution | null, name: string, file: string): Val | null {
  if (!resolution) return null;
  const hit = resolution.symbols?.[0];
  if (hit) return hitVal(env, hit, name);
  if (resolution.module) {
    const mod = toMod(env, resolution.module, resolution.module.module, 0, file);
    if (mod) return { kind: "module", mod };
  }
  return null;
}

/** The value of a bare name as seen at offset at of file. */
async function nameVal(env: Env, name: string, file: string, at: number | undefined, depth: number): Promise<Val | null> {
  if (depth > MAX_DEPTH) return null;
  if (isCurrent(env, file)) {
    const binding = at !== undefined
      ? lookupPyName(env.analysis, name, at)
      : (env.analysis.module.bindings.filter((item) => item.name === name).pop() ?? null);
    if (binding) return bindingVal(env, binding, depth + 1);
    if (isBuiltin(name)) return null;
  }
  return resolutionVal(env, await resolveName(env, name, file), name, file);
}

/** The class a type annotation names, or null for builtins and unknown names. */
async function classOfType(env: Env, type: TypeRef, depth: number): Promise<ClassDecl | null> {
  if (depth > MAX_DEPTH) return null;
  const { base } = pyGeneric(pyUnwrapType(type.expr));
  if (!/^[A-Za-z_][\w.]*$/.test(base)) return null;
  const parts = base.split(".");
  if (BUILTIN_TYPES.has(parts[parts.length - 1]) && (parts.length === 1 || /^(typing|builtins|collections|t)\./.test(base))) return null;
  let val = await nameVal(env, parts[0], type.file, type.at, depth + 1);
  for (const part of parts.slice(1)) {
    if (!val) return null;
    val = await firstValue(await attrMembers(env, val, part, depth + 1), depth + 1);
  }
  return val?.kind === "class" ? val.cls : null;
}

async function firstValue(members: Member[], depth: number): Promise<Val | null> {
  for (const member of members.slice(0, 3)) {
    const val = await member.value(depth);
    if (val) return val;
  }
  return null;
}

/** Class behind a value, and whether the value is the class object itself. */
async function classBehind(env: Env, val: Val, depth: number): Promise<{ cls: ClassDecl; isClass: boolean; superOnly?: boolean } | null> {
  if (val.kind === "object") return { cls: val.cls, isClass: false };
  if (val.kind === "class") return { cls: val.cls, isClass: true };
  if (val.kind === "super") return { cls: val.cls, isClass: false, superOnly: true };
  if (val.kind !== "instance") return null;
  const expr = pyUnwrapType(val.type.expr);
  const meta = /^(?:typing\.)?(?:type|Type)\[(.+)\]$/.exec(expr);
  const cls = await classOfType(env, { ...val.type, expr: meta ? meta[1] : expr }, depth + 1);
  return cls ? { cls, isClass: !!meta } : null;
}

/** Value of a local binding of the current text. */
async function bindingVal(env: Env, binding: PyBinding, depth: number): Promise<Val | null> {
  if (depth > MAX_DEPTH) return null;
  const file = env.req.path;
  if (binding.kind === "param" && binding.ofClass) {
    const cls = localClass(env, binding.ofClass);
    return binding.isClassRef ? { kind: "class", cls } : { kind: "object", cls };
  }
  if (binding.kind === "function") {
    const val: Val = { kind: "func", name: binding.name };
    if (binding.returns) val.returns = { expr: binding.returns, file, at: binding.offset };
    if (binding.scope?.methodOf) val.owner = localClass(env, binding.scope.methodOf);
    if (binding.decorators?.some((name) => lastSegment(name) === "property")) {
      return val.returns ? { kind: "instance", type: val.returns } : null;
    }
    return val;
  }
  if (binding.kind === "class" && binding.scope) return { kind: "class", cls: localClass(env, binding.scope) };
  if (binding.kind === "import" && binding.import) return importVal(env, binding.import, depth);
  const unpacked = !!binding.unpack && binding.unpack.length > 0;
  if (binding.typeExpr && (!unpacked || binding.kind === "param")) {
    return { kind: "instance", type: { expr: binding.typeExpr, file, at: binding.offset } };
  }
  if (!binding.initExpr || binding.star) return null;
  let val = await evalExpr(env, binding.initExpr, file, binding.valueFrom ?? binding.offset, depth + 1);
  if (val && binding.role === "iter") val = iterVal(val);
  else if (val && binding.role === "enter") val = await enterVal(env, val, depth + 1);
  for (const index of binding.unpack ?? []) val = val ? unpackVal(val, index) : null;
  return val;
}

/** What an import binds: the imported symbol, or a (sub)module. */
async function importVal(env: Env, spec: PyImportSpec, depth: number): Promise<Val | null> {
  const targets = await importTargets(env, spec, spec.name);
  if (targets.mod) return { kind: "module", mod: targets.mod };
  const hit = targets.hits[0];
  return hit ? hitVal(env, hit, spec.name ?? spec.bound) : null;
}

/**
 * Targets of an import as seen from the current file: import a.b binds the
 * top-level package a; from m import n is a declaration of m (following
 * re-exports natively) or the submodule m.n.
 */
async function importTargets(env: Env, spec: PyImportSpec, name: string | undefined): Promise<{ hits: PySymbolHit[]; mod: ModRef | null; external: boolean }> {
  const path = env.req.path;
  if (spec.kind === "import" || name === undefined) {
    const module = spec.kind === "import" && !spec.alias && name === undefined ? spec.module.split(".")[0] : spec.module;
    return { hits: [], mod: await importMod(env, module, spec.level, path), external: false };
  }
  if (name === "*") return { hits: [], mod: null, external: false };
  const base = await importMod(env, spec.module, spec.level, path);
  const hits = base ? await findSymbols(env, base.target, name) : [];
  if (hits.length > 0) return { hits, mod: null, external: base?.external ?? false };
  const sub = await importMod(env, spec.module ? spec.module + "." + name : name, spec.level, path);
  return { hits: [], mod: sub, external: sub?.external ?? false };
}

function iterVal(val: Val): Val | null {
  if (val.kind !== "instance") return null;
  const elem = pyElemType(val.type.expr);
  return elem ? { kind: "instance", type: { ...val.type, expr: elem } } : null;
}

function unpackVal(val: Val, index: number): Val | null {
  if (val.kind !== "instance") return null;
  const elem = pyTupleElem(val.type.expr, index);
  return elem ? { kind: "instance", type: { ...val.type, expr: elem } } : null;
}

/** with X() as x: __enter__'s annotated result, else the context manager itself. */
async function enterVal(env: Env, val: Val, depth: number): Promise<Val | null> {
  if (val.kind !== "object" && val.kind !== "instance") return val;
  const entered = await firstValue(await attrMembers(env, val, "__enter__", depth + 1), depth + 1);
  if (entered?.kind === "func" && entered.returns && pyUnwrapType(entered.returns.expr) !== "Self") {
    return callVal(env, entered, depth + 1);
  }
  return val;
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

/** Display kind of a local binding. */
function bindingKind(binding: PyBinding): string {
  switch (binding.kind) {
    case "param":
      return "param";
    case "function":
      if (binding.decorators?.some((name) => lastSegment(name) === "property")) return "property";
      return binding.scope?.methodOf ? "method" : "function";
    case "class":
      return "class";
    case "import":
      return "import";
    case "attribute":
      return "attribute";
    default:
      return "variable";
  }
}

function typedName(prefix: string, name: string, type?: string): string {
  return prefix + name + (type ? ": " + type : "");
}

function bindingSignature(binding: PyBinding, inClass: boolean): string {
  if (binding.signature) return binding.signature;
  if (binding.kind === "param") {
    const base = typedName("param " + (binding.star ?? ""), binding.name, binding.star ? undefined : binding.typeExpr);
    return base + (binding.defaultExpr ? " = " + binding.defaultExpr : "");
  }
  return typedName(inClass || binding.kind === "attribute" ? "attribute " : "var ", binding.name, binding.typeExpr);
}

function localMember(env: Env, binding: PyBinding, cls: ClassDecl | null): Member {
  const location = textLocation(env, binding.offset, binding.name, bindingKind(binding), bindingSignature(binding, !!cls), binding.doc);
  return {
    location,
    value: async (depth) => {
      const val = await bindingVal(env, binding, depth + 1);
      if (val?.kind === "func" && cls && !val.owner) val.owner = cls;
      return val;
    },
  };
}

function hitMember(env: Env, hit: PySymbolHit, name: string, owner: ClassDecl | undefined, external?: boolean): Member {
  return { location: hitLocation(env, hit, name, external), value: async () => hitVal(env, hit, name, owner) };
}

/** Members of a class named name; the nearest class that has it wins. */
async function membersOf(env: Env, cls: ClassDecl, name: string, depth: number, superOnly = false): Promise<Member[]> {
  if (depth > MAX_DEPTH) return [];
  const scope = cls.scope;
  if (scope) {
    if (!superOnly) {
      const own = pyClassMembers(scope, name);
      const body = own.find((binding) => binding.kind !== "attribute");
      const init = own.find((binding) => binding.kind === "attribute" && insideMethod(scope, binding.offset, "__init__"));
      const best = body ?? init ?? own[0];
      if (best) return [localMember(env, best, cls)];
    }
    for (const base of scope.bases ?? []) {
      const baseCls = await classOfType(env, { expr: base, file: env.req.path, at: scope.from }, depth + 1);
      if (!baseCls) continue;
      const found = await membersOf(env, baseCls, name, depth + 1);
      if (found.length > 0) return found;
    }
    if (superOnly || scope.parent?.kind !== "module") return [];
    // The saved file knows bases this text could not resolve.
    const hits = await findSymbols(env, env.req.path, name, cls.name);
    return hits.filter((hit) => hit.path !== env.req.path).map((hit) => hitMember(env, hit, name, cls));
  }
  if (superOnly) {
    for (const base of cls.hit?.bases ?? []) {
      const baseCls = await classOfType(env, { expr: base, file: cls.file }, depth + 1);
      if (!baseCls) continue;
      const found = await membersOf(env, baseCls, name, depth + 1);
      if (found.length > 0) return found;
    }
    return [];
  }
  const hits = await findSymbols(env, cls.file, name, cls.name);
  return hits.map((hit) => hitMember(env, hit, name, cls));
}

function insideMethod(cls: PyScope, offset: number, method: string): boolean {
  return cls.children.some((child) => child.kind === "function" && child.name === method && offset >= child.from && offset < child.to);
}

/** Stdlib modules installed under another name: os binds path = posixpath at import time. */
const MODULE_ALIASES: Record<string, string> = { "os.path": "posixpath" };

/** Members of a module: its declarations, else a submodule. */
async function moduleMembers(env: Env, mod: ModRef, name: string): Promise<Member[]> {
  const hits = await findSymbols(env, mod.target, name);
  if (hits.length > 0) return hits.map((hit) => hitMember(env, hit, name, undefined, mod.external));
  const subName = mod.module ? mod.module + "." + name : name;
  const sub =
    (await importMod(env, subName, mod.level, mod.from)) ??
    (mod.level === 0 && MODULE_ALIASES[subName] ? await importMod(env, MODULE_ALIASES[subName], 0, mod.from) : null);
  if (!sub) return [];
  return [{ location: moduleLocation(env, sub, name), value: async () => ({ kind: "module", mod: sub }) }];
}

/** Members reachable through val.name; empty when unknown. */
async function attrMembers(env: Env, val: Val, name: string, depth: number): Promise<Member[]> {
  if (depth > MAX_DEPTH) return [];
  if (val.kind === "module") return moduleMembers(env, val.mod, name);
  if (val.kind === "func") return [];
  const behind = await classBehind(env, val, depth + 1);
  if (behind) return membersOf(env, behind.cls, name, depth + 1, behind.superOnly);
  if (val.kind === "instance") {
    const result = builtinMethod(val.type.expr, name);
    if (result) {
      const returns: TypeRef = { ...val.type, expr: result };
      return [{ location: builtinLocation(name, pyUnwrapType(val.type.expr)), value: async () => ({ kind: "func", name, returns }) }];
    }
  }
  return [];
}

const MAPPING_TYPES = new Set(["dict", "Dict", "Mapping", "MutableMapping", "DefaultDict", "defaultdict", "OrderedDict", "Counter", "ChainMap"]);
const SEQUENCE_TYPES = new Set(["list", "List", "Sequence", "MutableSequence", "deque", "Deque", "set", "Set", "frozenset", "FrozenSet", "MutableSet", "AbstractSet"]);
const STR_TO_STR = new Set([
  "strip", "lstrip", "rstrip", "lower", "upper", "title", "capitalize", "casefold", "replace", "format",
  "format_map", "join", "center", "ljust", "rjust", "zfill", "expandtabs", "swapcase", "removeprefix",
  "removesuffix", "translate",
]);

/** Result type of calling a method of a builtin container or str, as text. */
function builtinMethod(type: string, name: string): string | null {
  const unwrapped = pyUnwrapType(type);
  const { base, args } = pyGeneric(unwrapped);
  const short = lastSegment(base);
  if (MAPPING_TYPES.has(short)) {
    const key = args[0] ?? "Any";
    const value = short === "Counter" ? "int" : (args[1] ?? "Any");
    if (name === "items") return "list[tuple[" + key + ", " + value + "]]";
    if (name === "keys") return "list[" + key + "]";
    if (name === "values") return "list[" + value + "]";
    if (name === "get" || name === "pop" || name === "setdefault") return value;
    if (name === "copy") return unwrapped;
    return null;
  }
  if (SEQUENCE_TYPES.has(short)) {
    if (name === "pop") return args[0] ?? null;
    if (name === "copy") return unwrapped;
    if (name === "index" || name === "count") return "int";
    return null;
  }
  if (short === "str") {
    if (STR_TO_STR.has(name)) return "str";
    if (name === "split" || name === "rsplit" || name === "splitlines") return "list[str]";
    if (name === "partition" || name === "rpartition") return "tuple[str, str, str]";
    if (name === "encode") return "bytes";
    if (/^(?:is\w+|startswith|endswith)$/.test(name)) return "bool";
    if (/^r?(?:find|index)$|^count$/.test(name)) return "int";
    return null;
  }
  if (short === "bytes" && name === "decode") return "str";
  return null;
}

/** Pseudo location of a builtin: something to describe, nothing to open. */
function builtinLocation(name: string, owner?: string): DefinitionLocation {
  const signature = owner ? owner + "." + name + "()" : (BUILTIN_SIGNATURES[name] ?? name);
  return { path: "", line: 1, column: 1, external: true, kind: "builtin", name, signature, detail: "builtins" };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

async function callVal(env: Env, val: Val, depth: number): Promise<Val | null> {
  if (depth > MAX_DEPTH) return null;
  if (val.kind === "class") return { kind: "object", cls: val.cls };
  if (val.kind === "func") {
    if (!val.returns) return null;
    const returns = pyUnwrapType(val.returns.expr);
    if ((returns === "Self" || returns === "typing.Self") && val.owner) return { kind: "object", cls: val.owner };
    return { kind: "instance", type: val.returns };
  }
  if (val.kind === "object" || val.kind === "instance") {
    const call = await firstValue(await attrMembers(env, val, "__call__", depth + 1), depth + 1);
    return call?.kind === "func" ? callVal(env, call, depth + 1) : null;
  }
  return null;
}

async function indexVal(env: Env, val: Val, args: string, depth: number): Promise<Val | null> {
  if (val.kind === "class") return val; // Generic[T] aliases keep the class.
  if (val.kind === "instance") {
    const { base, args: params } = pyGeneric(pyUnwrapType(val.type.expr));
    const short = lastSegment(base);
    let elem: string | null = null;
    if (MAPPING_TYPES.has(short)) elem = params[1] ?? null;
    else if (short === "tuple" || short === "Tuple") elem = /^\d+$/.test(args.trim()) ? pyTupleElem(val.type.expr, Number(args.trim())) : null;
    else if (/:/.test(args)) elem = pyUnwrapType(val.type.expr);
    else if (SEQUENCE_TYPES.has(short) || short === "str") elem = short === "str" ? "str" : (params[0] ?? null);
    if (elem) return { kind: "instance", type: { ...val.type, expr: elem } };
  }
  if (val.kind === "object" || val.kind === "instance") {
    const getitem = await firstValue(await attrMembers(env, val, "__getitem__", depth + 1), depth + 1);
    return getitem?.kind === "func" ? callVal(env, getitem, depth + 1) : null;
  }
  return null;
}

/** Type text of the elements of an iterable expression value. */
function elemText(val: Val | null): { expr: string; file: string; at?: number } | null {
  const elem = val ? iterVal(val) : null;
  return elem?.kind === "instance" ? elem.type : null;
}

/** Builtin calls whose result type follows from their arguments. */
async function builtinCall(env: Env, name: string, args: string, file: string, at: number | undefined, depth: number): Promise<Val | null | undefined> {
  const positional = callArgs(args);
  const arg = async (index: number) => (positional[index] ? evalExpr(env, positional[index], file, at, depth + 1) : null);
  const typed = (expr: string, from?: { file: string; at?: number }): Val => ({ kind: "instance", type: { expr, file: from?.file ?? file, at: from?.at ?? at } });
  switch (name) {
    case "super": {
      const context = at !== undefined && isCurrent(env, file) ? enclosingPyClass(env.analysis, at) : null;
      return context ? { kind: "super", cls: localClass(env, context.cls) } : null;
    }
    case "enumerate": {
      const elem = elemText(await arg(0));
      return elem ? typed("Iterator[tuple[int, " + elem.expr + "]]", elem) : null;
    }
    case "zip": {
      const elems = await Promise.all(positional.map(async (_, index) => elemText(await arg(index))));
      if (elems.length === 0 || elems.some((elem) => !elem || elem.file !== elems[0]!.file)) return null;
      return typed("Iterator[tuple[" + elems.map((elem) => elem!.expr).join(", ") + "]]", elems[0]!);
    }
    case "list": case "sorted": case "reversed": case "set": case "frozenset": case "iter": {
      const elem = elemText(await arg(0));
      const container = name === "set" || name === "frozenset" ? name : "list";
      return elem ? typed(container + "[" + elem.expr + "]", elem) : typed(container);
    }
    case "next": {
      const elem = elemText(await arg(0));
      return elem ? typed(elem.expr, elem) : null;
    }
    case "len": case "int": case "hash": case "ord": case "id":
      return typed("int");
    case "str": case "repr": case "chr": case "format": case "input":
      return typed("str");
    case "bool": case "isinstance": case "callable": case "hasattr":
      return typed("bool");
    case "dict": case "tuple": case "float": case "bytes":
      return typed(name);
    default:
      return undefined;
  }
}

async function applyStep(env: Env, val: Val, step: Step, file: string, at: number | undefined, depth: number): Promise<Val | null> {
  if (step.kind === "attr") return firstValue(await attrMembers(env, val, step.name, depth + 1), depth + 1);
  if (step.kind === "call") return callVal(env, val, depth + 1);
  return indexVal(env, val, step.args, depth + 1);
}

/** The value of an expression written at offset at of file. */
async function evalExpr(env: Env, source: string, file: string, at: number | undefined, depth: number): Promise<Val | null> {
  if (depth > MAX_DEPTH) return null;
  const chain = parseChain(source);
  if (!chain) return null;
  const { head, steps } = chain;
  let val: Val | null;
  let next = 0;
  if (head.kind === "literal") val = { kind: "instance", type: { expr: head.type, file, at } };
  else if (head.kind === "paren") val = await evalExpr(env, head.inner, file, at, depth + 1);
  else {
    const local = isCurrent(env, file) && at !== undefined ? lookupPyName(env.analysis, head.name, at) : null;
    const first = steps[0];
    if (!local && first?.kind === "call" && isBuiltin(head.name)) {
      const result = await builtinCall(env, head.name, first.args, file, at, depth + 1);
      if (result !== undefined) {
        val = result;
        next = 1;
      } else {
        val = null;
      }
    } else {
      val = local ? await bindingVal(env, local, depth + 1) : await nameVal(env, head.name, file, at, depth + 1);
    }
  }
  for (let index = next; index < steps.length && val; index++) {
    val = await applyStep(env, val, steps[index], file, at, depth + 1);
  }
  return val;
}

// ---------------------------------------------------------------------------
// Cursor resolution
// ---------------------------------------------------------------------------

interface Outcome {
  locations: DefinitionLocation[];
  approximate: boolean;
}

const NONE: Outcome = { locations: [], approximate: false };

function exact(locations: DefinitionLocation[]): Outcome {
  return { locations, approximate: false };
}

function approximate(locations: DefinitionLocation[]): Outcome {
  return { locations, approximate: true };
}

/** Readable type of a value for hover lines ("Client", "list[str]", "module os"). */
function displayVal(val: Val | null): string | undefined {
  if (!val) return undefined;
  if (val.kind === "instance") return pyUnwrapType(val.type.expr);
  if (val.kind === "object") return val.cls.name;
  if (val.kind === "class") return "type[" + val.cls.name + "]";
  if (val.kind === "module") return "module " + val.mod.module;
  return undefined;
}

async function bindingLocation(env: Env, binding: PyBinding): Promise<DefinitionLocation> {
  const inClass = env.analysis.scopes.some((scope) => scope.kind === "class" && scope.bindings.includes(binding));
  const location = textLocation(env, binding.offset, binding.name, bindingKind(binding), bindingSignature(binding, inClass), binding.doc);
  // Hover only: say what an untyped local holds when that is obvious.
  if (env.mode === "hover" && !binding.typeExpr && !binding.signature && binding.kind !== "import") {
    const type = displayVal(await bindingVal(env, binding, 0));
    if (type) location.signature = typedName(location.signature!.split(" ")[0] + " ", binding.name, type);
  }
  return location;
}

async function importLocations(env: Env, spec: PyImportSpec, name: string | undefined, label: string): Promise<DefinitionLocation[]> {
  const targets = await importTargets(env, spec, name);
  if (targets.mod) return [moduleLocation(env, targets.mod, label)];
  return targets.hits.map((hit) => hitLocation(env, hit, name ?? label, targets.external));
}

async function resolveImportRef(env: Env, cursor: PyCursor): Promise<Outcome> {
  const ref = cursor.importRef!;
  if (ref.name !== undefined && ref.spec.kind === "from") {
    return exact(await importLocations(env, ref.spec, ref.name, cursor.name));
  }
  const mod = await importMod(env, ref.module, ref.level, env.req.path);
  return mod ? exact([moduleLocation(env, mod, cursor.name)]) : NONE;
}

async function resolveBare(env: Env, cursor: PyCursor): Promise<Outcome> {
  const { name } = cursor;
  const binding = findPyBinding(env.analysis, name, cursor.from);
  if (binding?.kind === "import" && binding.import) {
    const found = await importLocations(env, binding.import, binding.import.kind === "from" ? binding.import.name : undefined, name);
    if (found.length > 0) return exact(found);
    return exact([await bindingLocation(env, binding)]);
  }
  if (binding) return exact([await bindingLocation(env, binding)]);
  if (isBuiltin(name)) return exact([builtinLocation(name)]);
  // Star imports and names the text does not bind: ask the saved module.
  const resolution = await resolveName(env, name, env.req.path);
  if (resolution?.symbols?.length) return exact(resolution.symbols.map((hit) => hitLocation(env, hit, name)));
  if (resolution?.module) {
    const mod = toMod(env, resolution.module, resolution.module.module, 0, env.req.path);
    if (mod) return exact([moduleLocation(env, mod, name)]);
  }
  return searchFallback(env, name, false);
}

async function resolveAttribute(env: Env, cursor: PyCursor): Promise<Outcome> {
  const receiver = await evalExpr(env, cursor.qualifierExpr ?? "", env.req.path, cursor.from, 0);
  if (receiver) {
    const members = await attrMembers(env, receiver, cursor.name, 0);
    if (members.length > 0) return exact(members.map((member) => member.location));
    // Builtin receivers have nothing on disk; a name search would only mislead.
    if (receiver.kind === "instance" && !(await classBehind(env, receiver, 0))) return NONE;
  }
  return memberFallback(env, cursor.name);
}

/** f(name=...): the parameter of the called function (or of __init__ for classes). */
async function resolveKeyword(env: Env, cursor: PyCursor): Promise<Outcome> {
  const callee = cursor.keywordOf!;
  const chain = parseChain(callee);
  if (!chain) return NONE;
  let members: Member[] = [];
  const last = chain.steps[chain.steps.length - 1];
  if (chain.head.kind === "name" && chain.steps.length === 0) {
    const binding = lookupPyName(env.analysis, chain.head.name, cursor.from);
    if (binding) members = [localMember(env, binding, null)];
    else {
      const resolution = await resolveName(env, chain.head.name, env.req.path);
      members = (resolution?.symbols ?? []).map((hit) => hitMember(env, hit, chain.head.kind === "name" ? chain.head.name : "", undefined));
    }
  } else if (last?.kind === "attr") {
    const receiver = await evalExpr(env, callee.slice(0, callee.lastIndexOf(".")), env.req.path, cursor.from, 0);
    if (receiver) members = await attrMembers(env, receiver, last.name, 0);
  }
  for (const member of members.slice(0, 3)) {
    let val = await member.value(0);
    let location = member.location;
    if (val?.kind === "class") {
      const init = (await attrMembers(env, val, "__init__", 0))[0];
      if (!init) return exact([location]);
      location = init.location;
      val = await init.value(0);
    }
    if (location.path === env.req.path) {
      const scope = env.analysis.scopes.find(
        (item) => item.kind === "function" && item.binding && textLocation(env, item.binding.offset, "", "").line === location.line,
      );
      const param = scope?.bindings.find((binding) => binding.kind === "param" && binding.name === cursor.name);
      if (param) return exact([await bindingLocation(env, param)]);
    }
    if (location.path) return exact([{ ...location, name: cursor.name, kind: "param" }]);
  }
  return NONE;
}

async function memberFallback(env: Env, name: string): Promise<Outcome> {
  const own: DefinitionLocation[] = [];
  for (const scope of env.analysis.scopes) {
    if (scope.kind !== "class") continue;
    const cls = localClass(env, scope);
    for (const binding of pyClassMembers(scope, name)) own.push(localMember(env, binding, cls).location);
  }
  for (const binding of env.analysis.module.bindings) {
    if (binding.name === name && binding.kind === "function") own.push(await bindingLocation(env, binding));
  }
  if (own.length > 0) return approximate(own);
  return searchFallback(env, name, true);
}

/** Line patterns for the workspace search fallback. */
function declPattern(name: string, member: boolean): string {
  const n = escapeRegex(name);
  const defs = "^\\s*(?:async\\s+)?def\\s+" + n + "\\b|^\\s*class\\s+" + n + "\\b";
  if (member) return defs + "|^\\s*self\\." + n + "\\s*(?::[^=]+)?=[^=]|^\\s+" + n + "\\s*:\\s*[\\w\\[\"']";
  return defs + "|^" + n + "\\s*(?::[^=]+)?=[^=]";
}

async function searchFallback(env: Env, name: string, member: boolean): Promise<Outcome> {
  // A hover is not an explicit request: never scan the workspace for it.
  if (env.mode === "hover") return NONE;
  const rows = await searchRows(env, declPattern(name, member));
  const word = new RegExp("\\b" + escapeRegex(name) + "\\b");
  return approximate(
    rows.map((row) => {
      const preview = row.preview.replace(/^…/, "").trim();
      const at = row.preview.startsWith("…") ? -1 : row.preview.search(word);
      const external = isExternal(env, row.path, false);
      const kind = /^(?:async\s+)?def\b/.test(preview) ? "function" : /^class\b/.test(preview) ? "class" : member ? "attribute" : "variable";
      return {
        path: row.path,
        line: row.line,
        // Previews are trimmed; the viewer re-checks the word on that line.
        column: at < 0 ? row.column : at + 1,
        external,
        kind,
        name,
        signature: preview.replace(/:\s*$/, ""),
        detail: external ? detail(env, row.path, row.line, true) : row.relPath + ":" + row.line,
      };
    }),
  );
}

const CALLABLE_KINDS = new Set(["function", "method", "class", "builtin"]);

/** Path+line dedupe, callables first for calls in approximate results, then the cap. */
function rank(outcome: Outcome, preferCallable: boolean): Outcome {
  const seen = new Set<string>();
  const unique = outcome.locations.filter((location) => {
    const key = location.path + ":" + location.line;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const score = (location: DefinitionLocation) =>
    (/(?:^|\/)tests?\/|_test\.py$|\/test_[^/]*\.py$/.test(location.path) ? 2 : 0) +
    (outcome.approximate && CALLABLE_KINDS.has(location.kind) !== preferCallable ? 1 : 0);
  const ordered = unique
    .map((location, index) => ({ location, index }))
    .sort((a, b) => score(a.location) - score(b.location) || a.index - b.index)
    .map((item) => item.location);
  return { locations: ordered.slice(0, MAX_LOCATIONS), approximate: outcome.approximate };
}

async function run(shared: Shared, req: PyNavRequest, mode: Mode): Promise<Outcome> {
  const cursor = pyCursorAt(req.text, req.offset);
  if (!cursor || cursor.inCommentOrString) return NONE;
  const env: Env = { shared, req, analysis: analyzePy(req.text), mode };
  if (cursor.importRef) return rank(await resolveImportRef(env, cursor), false);
  if (PY_KEYWORDS.has(cursor.name) && cursor.name !== "None" && cursor.name !== "True" && cursor.name !== "False") return NONE;
  if (cursor.name === "None" || cursor.name === "True" || cursor.name === "False") return NONE;
  let outcome: Outcome;
  if (cursor.keywordOf) outcome = await resolveKeyword(env, cursor);
  else if (cursor.qualifierExpr) outcome = await resolveAttribute(env, cursor);
  else outcome = await resolveBare(env, cursor);
  return rank(outcome, cursor.isCall);
}

/**
 * Definition and hover for Python without a language server. Native lookups
 * are cached for ttlMs (30 s) per importing directory, module query and
 * file name lookup, so repeated hovers over one document stay cheap.
 */
export function createPyResolver(deps: PyNavDeps, options: PyResolverOptions = {}): PyResolver {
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
    symbols: createMemo(ttl, max, now),
    names: createMemo(ttl, max, now),
    searches: createMemo(ttl, max, now),
  };
  return {
    async definition(request) {
      try {
        const outcome = await run(shared, request, "definition");
        // Builtins describe themselves in the hover but have no source to open.
        const locations = outcome.locations.filter((location) => location.path !== "");
        if (locations.length === 0) return { kind: "none" };
        return { kind: "locations", locations, approximate: outcome.approximate };
      } catch {
        return { kind: "none" };
      }
    },
    async hover(request) {
      try {
        const outcome = await run(shared, request, "hover");
        const best = outcome.locations[0];
        if (!best) return null;
        const info: HoverInfo = { name: best.name, kind: best.kind, signature: best.signature ?? best.kind + " " + best.name };
        if (best.doc) info.doc = best.doc;
        if (best.path !== "") info.location = best;
        if (outcome.approximate) info.approximate = true;
        return info;
      } catch {
        return null;
      }
    },
  };
}
