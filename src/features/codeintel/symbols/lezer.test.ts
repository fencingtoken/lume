import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, language, LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { CodeSymbol } from "@/features/codeintel/symbols";
import { isLezerOutlinePath, lezerCodeSymbols } from "@/features/codeintel/symbols/lezer";

/** One line per symbol: indentation by depth, kind, name, detail and line. */
function lines(symbols: CodeSymbol[]): string[] {
  return symbols.map(
    (symbol) =>
      "  ".repeat(symbol.depth) +
      symbol.kind +
      " " +
      symbol.name +
      (symbol.detail === undefined ? "" : " [" + symbol.detail + "]") +
      " :" +
      symbol.line,
  );
}

async function outline(path: string, text: string): Promise<string[]> {
  const symbols = await lezerCodeSymbols(path, text);
  assert.ok(symbols, "no Lezer outline for " + path);
  return lines(symbols);
}

const RUST = [
  "//! fn not_a_symbol() in a doc comment",
  "#[derive(Debug, Clone)]",
  "pub struct Point<T: Copy + Default> {",
  "    x: T,",
  "}",
  "",
  "pub trait Draw: Send {",
  "    type Output;",
  "    fn draw(&self) -> Self::Output;",
  "}",
  "",
  "impl<T> Draw for Point<T>",
  "where",
  "    T: Copy + Default,",
  "{",
  "    type Output = ();",
  "    fn draw(&self) {}",
  "}",
  "",
  "impl Point<f64> {",
  "    pub const fn new(",
  "        x: f64,",
  "    ) -> Self {",
  "        fn helper() {}",
  '        let s = "fn fake() {}";',
  "        Point { x }",
  "    }",
  "}",
  "",
  "pub mod geometry {",
  "    pub static ORIGIN: (i32, i32) = (0, 0);",
  "    pub type Pair = (i32, i32);",
  "}",
  "",
  "macro_rules! square {",
  "    ($x:expr) => { $x * $x };",
  "}",
  "",
  'unsafe extern "C" {',
  "    fn abs(x: i32) -> i32;",
  "}",
  "",
  "pub(crate) enum Shape { Circle(f64), Rect { w: f64, h: f64 } }",
  "const LIMIT: usize = 8;",
  "pub async unsafe fn spawn<F>(f: F) where F: FnOnce() {}",
  "mod tests;",
].join("\n");

test("rust: items, impl blocks with methods as children, macros and modules", async () => {
  assert.deepEqual(await outline("src/lib.rs", RUST), [
    "struct Point :3",
    "interface Draw :7",
    "  type Output :8",
    "  method draw :9",
    "type Point<T> [impl Draw] :12",
    "  type Output :16",
    "  method draw :17",
    "type Point<f64> [impl] :20",
    "  method new :21",
    "module geometry :30",
    "  constant ORIGIN :31",
    "  type Pair :32",
    "function square [macro] :35",
    "function abs :40",
    "enum Shape :43",
    "constant LIMIT :44",
    "function spawn :45",
    "module tests :46",
  ]);
});

test("rust: bodies, strings and comments contribute nothing", async () => {
  // The line regex listed helper (a fn inside a body) as a method and read
  // pub const fn new as a constant named fn.
  const tree = await outline("src/lib.rs", RUST);
  assert.ok(!tree.some((line) => /helper|fake|not_a_symbol|constant fn/.test(line)));
});

const CPP = [
  "#pragma once",
  "namespace app {",
  "namespace detail {",
  "template <typename T, int N = 4>",
  "class Box : public Base<T> {",
  "public:",
  "  Box();",
  "  ~Box();",
  "  template <typename U>",
  "  U as() const;",
  "  T get() const { return v_; }",
  "  Box& operator=(const Box& other);",
  "  operator bool() const;",
  "  struct Inner { int depth; };",
  "private:",
  "  T v_;",
  "};",
  "}  // namespace detail",
  "",
  "typedef void (*Callback)(int code);",
  "using Str = std::basic_string<char>;",
  "enum class Color : unsigned { Red, Green };",
  "struct Fwd;",
  "",
  "static inline const std::vector<std::pair<int, int>>&",
  "pairs_for(int key,",
  "          int fallback) {",
  "  return cache;",
  "}",
  "}",
  "",
  "template <typename T>",
  "T app::detail::Box<T>::get_twice() const { return v_ + v_; }",
  "",
  'extern "C" {',
  "int c_api(void);",
  "}",
  "int main(int argc, char** argv) { return 0; }",
].join("\n");

test("cpp: namespaces, templates, members, aliases and qualified definitions", async () => {
  assert.deepEqual(await outline("include/box.hpp", CPP), [
    "module app :2",
    "  module detail :3",
    "    class Box :5",
    "      method Box :7",
    "      method ~Box :8",
    "      method as :10",
    "      method get :11",
    "      method operator= :12",
    "      method operator bool :13",
    "      struct Inner :14",
    "  type Callback :20",
    "  type Str :21",
    "  enum Color :22",
    "  function pairs_for :26",
    "method get_twice [app::detail::Box<T>] :33",
    "function c_api :36",
    "function main :38",
  ]);
});

test("cpp: forward declarations and enum class are not misread", async () => {
  // The line regex listed enum class Color as a class named class and the
  // forward declaration struct Fwd; as a struct.
  const tree = await outline("include/box.hpp", CPP);
  assert.ok(!tree.some((line) => /class class|Fwd/.test(line)));
});

test("c sources use the same tree walk", async () => {
  const text = ["typedef struct { int x, y; } point_t;", "static int add(int a,", "               int b) { return a + b; }"].join("\n");
  assert.deepEqual(await outline("src/add.c", text), ["type point_t :1", "function add :2"]);
});

test("only Rust and C/C++ paths take the tree outline", async () => {
  assert.equal(isLezerOutlinePath("a.rs"), true);
  assert.equal(isLezerOutlinePath("a.hh"), true);
  for (const path of ["a.ts", "a.go", "a.py", "a.java", "a.kt", "a.swift"]) {
    assert.equal(isLezerOutlinePath(path), false, path);
    assert.equal(await lezerCodeSymbols(path, "fn x() {}"), null, path);
  }
});

test("a large file without a finished editor tree keeps the regex outline", async () => {
  const text = "fn f() {}\n".repeat(30_000);
  assert.equal(await lezerCodeSymbols("big.rs", text), null);
});

test("the open editor's tree is reused when it holds the same text", async () => {
  const description = LanguageDescription.matchFilename(languages, "lib.rs");
  assert.ok(description);
  const support = await description.load();
  const state = EditorState.create({ doc: RUST, extensions: [support] });
  // The conditions lezerCodeSymbols checks before taking the editor's tree.
  assert.equal(state.facet(language), support.language);
  assert.ok(ensureSyntaxTree(state, state.doc.length, 200));
  assert.deepEqual(await lezerCodeSymbols("src/lib.rs", RUST, state), await lezerCodeSymbols("src/lib.rs", RUST));
  // A stale state (different text) is ignored rather than outlined.
  const stale = EditorState.create({ doc: "fn other() {}", extensions: [support] });
  assert.deepEqual(await lezerCodeSymbols("src/lib.rs", RUST, stale), await lezerCodeSymbols("src/lib.rs", RUST));
});
