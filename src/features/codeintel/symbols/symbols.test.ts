import { test } from "node:test";
import assert from "node:assert/strict";
import { declarationPattern, extractCodeSymbols } from "@/features/codeintel/symbols";
import type { CodeSymbol } from "@/features/codeintel/symbols";

/** One line per symbol: indentation by depth, kind, name and detail. */
function outline(text: string, path = "main.go"): string[] {
  return extractCodeSymbols(path, text).map(
    (symbol) =>
      "  ".repeat(symbol.depth) +
      symbol.kind +
      " " +
      symbol.name +
      (symbol.detail === undefined ? "" : " " + symbol.detail),
  );
}

function find(symbols: CodeSymbol[], name: string): CodeSymbol {
  const symbol = symbols.find((candidate) => candidate.name === name);
  assert.ok(symbol, "missing symbol " + name);
  return symbol;
}

test("go: generic declarations and method receivers", () => {
  const text = [
    "package demo",
    "",
    "func Index[S ~[]E, E comparable](s S, v E) int {",
    "\tfor i := range s {",
    "\t\tif v == s[i] {",
    "\t\t\treturn i",
    "\t\t}",
    "\t}",
    "\treturn -1",
    "}",
    "",
    "type Set[K comparable, V any] map[K]V",
    "",
    "type List[T any] struct {",
    "\thead *node[T]",
    "}",
    "",
    "func (l *List[T]) Push(v T) {}",
    "",
    "func (m *Map[K, V]) Load(key K) (value V, ok bool) { return }",
    "",
    'func (Server) Name() string { return "" }',
    "",
    "func (s Server) Addr() string { return s.addr }",
  ].join("\n");
  assert.deepEqual(outline(text), [
    "function Index",
    "type Set map[K]V",
    "struct List struct",
    "  field head *node[T]",
    "method Push (*List)",
    "method Load (*Map)",
    "method Name (Server)",
    "method Addr (Server)",
  ]);
});

test("go: braces, parens and keywords in comments and strings are ignored", () => {
  const text = [
    "package demo",
    "",
    "var (",
    "\tusage = `",
    ")",
    "func fake() {",
    "`",
    "\tafter = 1",
    ")",
    "",
    "/*",
    "func x( ) {",
    "*/",
    "",
    "func real() {",
    '\topen := "{"',
    "\tr := '{'",
    '\t_ = "\\"}" // }',
    "}",
    "",
    "// func commented() {}",
    "func last() {}",
  ].join("\n");
  assert.deepEqual(outline(text), [
    "variable usage",
    "variable after",
    "function real",
    "function last",
  ]);
});

test("go: struct fields and interface methods are children of their type", () => {
  const text = [
    "package demo",
    "",
    "type Server struct {",
    "\t*sync.Mutex",
    "\tfmt.Stringer",
    "\tList[int]",
    '\tAddr, Host string `json:"addr"`',
    "\tHandler    func(w ResponseWriter, r *Request) error",
    "\tconns      map[*conn]struct{}",
    "\tbuf        [4]byte",
    "\tlimits     struct {",
    "\t\tmax int",
    "\t}",
    "\tcases      []struct{ in, want string }",
    "\t_          noCopy",
    "}",
    "",
    "type Handler interface {",
    "\tServeHTTP(w ResponseWriter, r *Request)",
    "\tio.Closer",
    "}",
    "",
    "type Number interface {",
    "\t~int | ~int64 |",
    "\t\t~float64",
    "}",
    "",
    "type point struct{ x, y int }",
    "",
    "type empty struct{}",
    "",
    "type anything interface{}",
  ].join("\n");
  assert.deepEqual(outline(text), [
    "struct Server struct",
    "  field Mutex *sync.Mutex",
    "  field Stringer fmt.Stringer",
    "  field List List[int]",
    "  field Addr string",
    "  field Host string",
    "  field Handler func(w ResponseWriter, r *Request) error",
    "  field conns map[*conn]struct{}",
    "  field buf [4]byte",
    "  field limits struct",
    "    field max int",
    "  field cases []struct{…}",
    "  field _ noCopy",
    "interface Handler interface",
    "  method ServeHTTP",
    "  field Closer io.Closer",
    "interface Number interface",
    "struct point struct",
    "  field x int",
    "  field y int",
    "struct empty struct{}",
    "interface anything interface{}",
  ]);
});

test("go: grouped const, var and type blocks", () => {
  const text = [
    "package demo",
    "",
    "const (",
    "\tKindA Kind = iota",
    "\tKindB",
    "\t_",
    "\tKindC",
    "\tx, y = 1, 2",
    "\tz",
    ")",
    "",
    "const Version string = \"1.0\"",
    "",
    "var (",
    "\tmu, other sync.Mutex",
    "\tdefaults = Config{",
    "\t\tName: \"x\",",
    "\t\tPort: 80,",
    "\t}",
    "\thook = func(w io.Writer) error {",
    "\t\tvar inner = 2",
    "\t\treturn nil",
    "\t}",
    "\tErrClosed error = errors.New(\"closed\")",
    ")",
    "",
    "var config struct {",
    "\tPort int",
    "}",
    "",
    "type (",
    "\tAlias = other.T",
    "\tID    int64",
    "\tPair[K comparable, V any] struct {",
    "\t\tKey K",
    "\t}",
    "\tArr [4]int",
    ")",
  ].join("\n");
  assert.deepEqual(outline(text), [
    "constant KindA Kind",
    "constant KindB Kind",
    "constant _ Kind",
    "constant KindC Kind",
    "constant x",
    "constant y",
    "constant z",
    "constant Version string",
    "variable mu sync.Mutex",
    "variable other sync.Mutex",
    "variable defaults",
    "variable hook",
    "variable ErrClosed error",
    "variable config struct",
    "  field Port int",
    "type Alias = other.T",
    "type ID int64",
    "struct Pair struct",
    "  field Key K",
    "type Arr [4]int",
  ]);
});

test("go: only top-level declarations, never locals or func-literal internals", () => {
  const text = [
    "package demo",
    "",
    "func run() {",
    "\tvar wg sync.WaitGroup",
    "\tconst limit = 3",
    "\ttype local struct {",
    "\t\tfield int",
    "\t}",
    "\tgo func() {",
    "\t\tvar inner int",
    "\t}()",
    "}",
    "",
    "var handler = func(w io.Writer) {",
    "\ttype hidden int",
    "\tvar nested = 1",
    "}",
    "",
    "func after() {}",
  ].join("\n");
  assert.deepEqual(outline(text), ["function run", "variable handler", "function after"]);
});

test("go: positions point at the name token and ids are unique", () => {
  const text = [
    "package demo",
    "",
    "func (s *Server) S() {}",
    "",
    "type T struct{ A, B int }",
    "",
    "var é, ü = 1, 2",
  ].join("\r\n");
  const symbols = extractCodeSymbols("main.go", text);
  assert.deepEqual(
    symbols.map((symbol) => [symbol.name, symbol.line, symbol.column]),
    [
      ["S", 3, 18],
      ["T", 5, 6],
      ["A", 5, 16],
      ["B", 5, 19],
      ["é", 7, 5],
      ["ü", 7, 8],
    ],
  );
  assert.equal(new Set(symbols.map((symbol) => symbol.id)).size, symbols.length);
  assert.equal(find(symbols, "S").id, "method:S:3");
  assert.equal("detail" in find(symbols, "é"), false);
});

test("go: recovers from unbalanced code while editing", () => {
  const text = [
    "package demo",
    "",
    "func open() {",
    "\tif ready {",
    '\t\ts := "unterminated',
    "}",
    "",
    "type Partial struct {",
    "\tA int",
    "",
    "func next() {}",
  ].join("\n");
  assert.deepEqual(outline(text), [
    "function open",
    "struct Partial struct",
    "  field A int",
    "function next",
  ]);
});

test("go: tells array lengths from type parameter lists", () => {
  const text = [
    "package demo",
    "",
    "type A [N]int",
    "type B [N * 2]byte",
    "type C[P *struct{}] struct{}",
    "type D [P *int]int",
    "type E[P *int,] int",
    "type F[T interface{ ~int }] []T",
  ].join("\n");
  assert.deepEqual(outline(text), [
    "type A [N]int",
    "type B [N * 2]byte",
    "struct C struct{}",
    "type D [P *int]int",
    "type E int",
    "type F []T",
  ]);
});

test("go: details are single-line and bounded", () => {
  const text = [
    "package demo",
    "",
    "type HandlerFunc func(",
    "\tw ResponseWriter, // the writer",
    "\tr *Request,",
    ")",
    "",
    "type Wide func(" +
      Array.from({ length: 20 }, (_, index) => "argument" + index + " int").join(", ") +
      ")",
  ].join("\n");
  const symbols = extractCodeSymbols("main.go", text);
  assert.equal(find(symbols, "HandlerFunc").detail, "func(w ResponseWriter, r *Request)");
  const wide = find(symbols, "Wide").detail ?? "";
  assert.equal(wide.length, 120);
  assert.ok(wide.startsWith("func(argument0 int, argument1 int"));
  assert.ok(wide.endsWith("…"));
});

test("python: strings and comments never produce symbols", () => {
  const text = [
    '"""Module docstring.',
    "",
    "def fake():",
    "    pass",
    "",
    "class Fake:",
    "    pass",
    '"""',
    "# def commented(): pass",
    "PATTERN = r'\\d+(' + b\"class X:\" + rb'\\''",
    "message = f\"{name!r:>{width}} {'def inner():'} {data[\"key\"]}\"",
    "template = '''",
    "class AlsoFake:",
    "'''",
    "",
    "def real():",
    "    '''Docstring with class Inner: and def x(): inside.'''",
  ].join("\n");
  assert.deepEqual(outline(text, "main.py"), [
    "constant PATTERN",
    "variable message",
    "variable template",
    "function real ()",
  ]);
});

test("python: module-level assignments", () => {
  const text = [
    "import os",
    'T = TypeVar("T")',
    "UserId = typing.NewType(\"UserId\", int)",
    "MAX_SIZE = 10",
    "_cache: dict[str, int] = {}",
    "Vector: TypeAlias = list[float]",
    "type Pair[K] = tuple[K, K]",
    "a, (b, *rest) = 1, (2, 3, 4)",
    "x = y = 0",
    "counter += 1",
    "obj.attr = 1",
    "items[0] = 2",
    "handler = lambda event, retry=3: event",
    "first = 1; second = 2",
    "",
    "try:",
    "    import json",
    "except ImportError:",
    "    json = None",
    "",
    'if __name__ == "__main__":',
    "    args = parse()",
  ].join("\n");
  assert.deepEqual(outline(text, "main.py"), [
    "type T",
    "type UserId",
    "constant MAX_SIZE",
    "variable _cache dict[str, int]",
    "type Vector = list[float]",
    "type Pair = tuple[K, K]",
    "variable a",
    "variable b",
    "variable rest",
    "variable x",
    "variable y",
    "variable handler",
    "variable first",
    "variable second",
    "variable json",
    "variable args",
  ]);
});

test("python: class members are children with decorators and signatures", () => {
  const text = [
    "@dataclass(frozen=True)",
    "class Point(Base, metaclass=ABCMeta):",
    '    """Point."""',
    "    x: int",
    "    y: int = field(default=0)",
    '    label: "str | None" = None',
    "    ORIGIN = None",
    "    a, b = 1, 2",
    "",
    "    class Config:",
    "        frozen = True",
    "",
    "    @property",
    "    def norm(self) -> float:",
    "        return 0.0",
    "",
    "    @norm.setter",
    "    def norm(self, value):",
    "        pass",
    "",
    "    @staticmethod",
    "    def make(a, b=2, *args, key, **kwargs):",
    "        pass",
    "",
    "    @classmethod",
    "    @abc.abstractmethod",
    '    def parse(cls, data: str) -> "Point":',
    "        pass",
    "",
    "    @functools.lru_cache(maxsize=None)",
    "    async def fetch(self, url, /, *, timeout=10):",
    "        pass",
    "",
    "    if DEBUG:",
    "        def debug(self): pass",
    "",
    "class Empty: pass",
    "",
    "def top(path: str, *, mode: int = 0) -> dict[str, int]:",
    "    pass",
  ].join("\n");
  assert.deepEqual(outline(text, "main.py"), [
    "class Point (Base, metaclass=ABCMeta)",
    "  field x int",
    "  field y int",
    '  field label "str | None"',
    "  field ORIGIN",
    "  field a",
    "  field b",
    "  class Config",
    "    field frozen",
    "  method norm @property -> float",
    "  method norm @norm.setter",
    "  method make @staticmethod (a, b, *args, key, **kwargs)",
    '  method parse @classmethod @abstractmethod (data) -> "Point"',
    "  method fetch (url, timeout)",
    "  method debug ()",
    "class Empty",
    "function top (path, mode) -> dict[str, int]",
  ]);
});

test("python: locals and nested function bodies stay out", () => {
  const text = [
    "def outer(items):",
    "    total = 0",
    "    def inner():",
    "        nested = 1",
    "    class Local:",
    "        hidden = 2",
    "    for item in items:",
    "        total += item",
    "    return total",
    "",
    "class Service:",
    "    def run(self):",
    "        self.state = 1",
    "        result = 2",
    "",
    "after = 1",
  ].join("\n");
  assert.deepEqual(outline(text, "main.py"), [
    "function outer (items)",
    "class Service",
    "  method run ()",
    "variable after",
  ]);
});

test("python: positions, tabs, CRLF and unclosed brackets", () => {
  const text = [
    "class A:",
    "\tx = 1",
    "\tdef m(self):",
    "\t\tpass",
    "value = call(",
    "",
    "async def after():",
    "    pass",
    "é = 1",
  ].join("\r\n");
  const symbols = extractCodeSymbols("main.py", text);
  assert.deepEqual(
    symbols.map((symbol) => [symbol.name, symbol.depth, symbol.line, symbol.column]),
    [
      ["A", 0, 1, 7],
      ["x", 1, 2, 2],
      ["m", 1, 3, 6],
      ["value", 0, 5, 1],
      ["after", 0, 7, 11],
      ["é", 0, 9, 1],
    ],
  );
  assert.equal(find(symbols, "A").id, "class:A:1");
  assert.equal(new Set(symbols.map((symbol) => symbol.id)).size, symbols.length);
  assert.deepEqual(outline("from x import y\nclass Stub:\n    def f(self) -> int: ...\n", "stub.pyi"), [
    "class Stub",
    "  method f () -> int",
  ]);
});

// Other languages keep the line-based rules; these snapshots guard against
// accidental changes while the Go and Python parsers evolve.
function rows(path: string, text: string): Array<[string, string, number, number, number]> {
  return extractCodeSymbols(path, text).map((symbol) => {
    assert.equal(symbol.detail, undefined);
    assert.equal(symbol.id, symbol.kind + ":" + symbol.name + ":" + symbol.line);
    return [symbol.kind, symbol.name, symbol.line, symbol.column, symbol.depth];
  });
}

test("typescript outline is unchanged", () => {
  const text = [
    'import { x } from "./x";',
    "",
    "export function foo(a: number) {",
    "  return a;",
    "}",
    "export default class Bar {",
    "  private baz(x: string): void {",
    "  }",
    "  static async qux() {",
    "  }",
    "}",
    "export interface Shape {",
    "  area(): number;",
    "}",
    "export type Id = string;",
    "export enum Color { Red }",
    "export const answer = 42;",
    "let local = 1;",
    "// function commented() {}",
  ].join("\n");
  assert.deepEqual(rows("sample.ts", text), [
    ["function", "foo", 3, 17, 0],
    ["class", "Bar", 6, 22, 0],
    ["method", "baz", 7, 11, 1],
    ["method", "qux", 9, 16, 1],
    ["interface", "Shape", 12, 18, 0],
    ["type", "Id", 15, 13, 0],
    ["enum", "Color", 16, 13, 0],
    ["variable", "answer", 17, 14, 0],
    ["variable", "local", 18, 5, 0],
  ]);
});

test("rust outline is unchanged", () => {
  const text = [
    "pub struct Point { x: i32 }",
    "enum Shape { Circle }",
    "pub trait Draw {",
    "    fn draw(&self);",
    "}",
    "impl Draw for Point {",
    "    pub fn draw(&self) {}",
    "}",
    "pub(crate) const MAX: u32 = 10;",
    'static NAME: &str = "x";',
    "type Alias = u8;",
    "async fn main() {}",
  ].join("\n");
  assert.deepEqual(rows("sample.rs", text), [
    ["struct", "Point", 1, 12, 0],
    ["enum", "Shape", 2, 6, 0],
    ["interface", "Draw", 3, 11, 0],
    ["method", "draw", 4, 8, 2],
    ["method", "draw", 7, 12, 2],
    ["constant", "MAX", 9, 18, 0],
    ["constant", "NAME", 10, 8, 0],
    ["type", "Alias", 11, 6, 0],
    ["function", "main", 12, 10, 0],
  ]);
});

test("the Go declaration pattern is a valid regex for funcs, methods and types", () => {
  const pattern = new RegExp(declarationPattern("/w/main.go", "Handler"));
  assert.ok(pattern.test("type Handler interface {"));
  assert.ok(pattern.test("func Handler() {}"));
  assert.ok(pattern.test("func (s *server) Handler() {}"));
  assert.ok(!pattern.test("func run(h Handler) error {"));
});

test("java: methods without modifiers, generic methods, records, @interface, constructors", () => {
  const text = [
    "package demo;",
    "",
    "@Retention(RUNTIME)",
    "public @interface Marker {",
    "  String value() default \"\";",
    "}",
    "",
    "public record Point(int x, int y) {",
    "  Point {",
    "    check(x);",
    "  }",
    "}",
    "",
    "final class Box<T> extends Base implements Comparable<Box<T>> {",
    "  private final T value;",
    "",
    "  Box(T value) {",
    "    this.value = value;",
    "  }",
    "",
    "  public Box() {",
    "    this(null);",
    "  }",
    "",
    "  T get() {",
    "    return value;",
    "  }",
    "",
    "  static <U> Box<U> of(U value) {",
    "    return new Box<>(value);",
    "  }",
    "",
    "  @Override",
    "  public int compareTo(Box<T> other) {",
    "    helper(other);",
    "    return Integer.compare(1, 2);",
    "  }",
    "",
    "  java.util.Map<String, List<T>> index() { return null; }",
    "  int[] counts() { return null; }",
    "}",
    "",
    "interface Shape {",
    "  double area();",
    "  enum Kind { ROUND, SQUARE }",
    "}",
  ].join("\n");
  const symbols = extractCodeSymbols("/w/src/main/java/demo/Box.java", text);
  const names = symbols.map((symbol) => symbol.kind + " " + symbol.name);
  assert.deepEqual(names, [
    "interface Marker",
    "method value",
    "class Point",
    "class Box",
    "method Box",
    "method Box",
    "method get",
    "method of",
    "method compareTo",
    "method counts",
    "interface Shape",
    "method area",
    "enum Kind",
  ]);
  assert.equal(find(symbols, "get").line, 25);
  assert.equal(find(symbols, "of").column, 21);
});

test("java: declarationPattern finds declarations, not calls", () => {
  const types = new RegExp(declarationPattern("/w/A.java", "Box"));
  assert.ok(types.test("final class Box<T> extends Base {"));
  assert.ok(types.test("  public Box(T value) {"));
  assert.ok(types.test("public record Box(int x) {}"));
  assert.ok(!types.test("    Box box = new Box(1);"));
  assert.ok(!types.test("    return new Box<>(value);"));
  const method = new RegExp(declarationPattern("/w/A.java", "get"));
  assert.ok(method.test("  T get() {"));
  assert.ok(method.test("  public static <U> List<U> get(int i) {"));
  assert.ok(method.test("  @Override public String get();"));
  assert.ok(!method.test("    return get();"));
  assert.ok(!method.test("    get();"));
  assert.ok(!method.test("    box.get();"));
  const field = new RegExp(declarationPattern("/w/A.java", "value"));
  assert.ok(field.test("  private final Map<String, Integer> value = new HashMap<>();"));
  const annotation = new RegExp(declarationPattern("/w/A.java", "Marker"));
  assert.ok(annotation.test("public @interface Marker {"));
  const constant = new RegExp(declarationPattern("/w/A.java", "ROUND"));
  assert.ok(constant.test("  ROUND,"));
  assert.ok(constant.test("  ROUND(1.0) {"));
});

test("java: the cross-file declaration search stays in .java files", async () => {
  const { declarationInclude } = await import("@/features/codeintel/symbols");
  assert.equal(declarationInclude("/w/src/A.java"), "*.java");
  assert.equal(declarationInclude("/w/main.go"), "*.go");
  assert.equal(declarationInclude("/w/a.ts"), null);
});
