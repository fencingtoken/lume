import { test } from "node:test";
import assert from "node:assert/strict";
import { declarationPattern, extractCodeSymbols } from "@/features/codeintel/symbols";
import type { CodeSymbol } from "@/features/codeintel/symbols";

function find(symbols: CodeSymbol[], name: string): CodeSymbol {
  const symbol = symbols.find((candidate) => candidate.name === name);
  assert.ok(symbol, "missing symbol " + name);
  return symbol;
}

// Go and Python outlines moved to the native scanners (go_outline / py_outline)
// and their tests live in src-tauri/src/lang/{go,python}/outline.rs. The
// browser preview and same-file fallback keep the generic line-based rules;
// these tests guard the other languages against accidental changes.

test("generic fallback still lists Go and Python declarations in the browser preview", () => {
  const go = extractCodeSymbols(
    "main.go",
    ["package demo", "func Run() {}", "func (s *Server) Serve() {}", "type Config struct{}", "const Limit = 3", "var ready = true"].join("\n"),
  );
  assert.deepEqual(
    go.map((symbol) => symbol.kind + " " + symbol.name),
    ["function Run", "method Serve", "struct Config", "constant Limit", "variable ready"],
  );
  const py = extractCodeSymbols("main.py", "class A:\n    def m(self): pass\n");
  assert.deepEqual(
    py.map((symbol) => symbol.kind + " " + symbol.name),
    ["class A", "function m"],
  );
});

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
    '  String value() default "";',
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
