import { test } from "node:test";
import assert from "node:assert/strict";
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

/** Offset inside word, located through a snippet that contains it. */
function at(text: string, snippet: string, word: string, occurrence = 0): number {
  let start = -1;
  for (let i = 0; i <= occurrence; i++) start = text.indexOf(snippet, start + 1);
  assert.ok(start >= 0, "snippet not found: " + snippet);
  return start + snippet.indexOf(word) + 1;
}

function lineOf(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

test("blankGoSource keeps length and newlines but blanks comments and literal contents", () => {
  const source = 'x := "a{b}" // c(d)\n/* e\nf */ y := ' + "\x60g\nh\x60" + " + 'i'";
  const blank = blankGoSource(source);
  assert.equal(blank.length, source.length);
  assert.deepEqual(
    [...blank].map((ch, i) => (ch === "\n" ? i : -1)).filter((i) => i >= 0),
    [...source].map((ch, i) => (ch === "\n" ? i : -1)).filter((i) => i >= 0),
  );
  assert.ok(!/[a-i{}()]/.test(blank.replace(/\b[xy]\b/g, "")), blank);
  assert.ok(blank.startsWith('x := "    "'), blank);
});

test("parseGoImportSpecs reads single, grouped, aliased and raw imports", () => {
  const source = [
    "package main",
    "",
    'import "fmt"',
    "import (",
    '\t"net/http" // web',
    "\tredis " + '"github.com/redis/go-redis/v9"',
    '\t_ "embed"',
    '\t. "math"',
    "\t\x60strings\x60",
    ")",
    "",
    'var s = "import \\"nope\\""',
  ].join("\n");
  const specs = parseGoImportSpecs(source);
  assert.deepEqual(
    specs.map((spec) => [spec.alias ?? null, spec.path, spec.line]),
    [
      [null, "fmt", 3],
      [null, "net/http", 5],
      ["redis", "github.com/redis/go-redis/v9", 6],
      ["_", "embed", 7],
      [".", "math", 8],
      [null, "strings", 9],
    ],
  );
  const redis = specs[2];
  assert.equal(source.slice(redis.from, redis.to), '"github.com/redis/go-redis/v9"');
  assert.equal(source.slice(redis.aliasFrom, redis.aliasTo), "redis");
});

test("guessGoPackageName follows the goimports rules", () => {
  const cases: [string, string][] = [
    ["fmt", "fmt"],
    ["net/http", "http"],
    ["github.com/redis/go-redis/v9", "redis"],
    ["gopkg.in/yaml.v3", "yaml"],
    ["github.com/mattn/go-sqlite3", "sqlite3"],
    ["github.com/opentracing/opentracing-go", "opentracing"],
    ["github.com/jackc/pgx/v5", "pgx"],
    ["k8s.io/client-go/kubernetes", "kubernetes"],
  ];
  for (const [path, name] of cases) assert.equal(guessGoPackageName(path), name, path);
});

const cursorSource = [
  "package main",
  "",
  "import (",
  '\t"net/http"',
  '\tcfg "example.com/app/internal/config"',
  ")",
  "",
  "type Point struct{ X, Y int }",
  "",
  "func run(s *Server, items []Item) {",
  "\t// s.Comment mentions Name",
  '\t_ = "s.Name in a string"',
  "\t_ = s.cfg.Timeout",
  "\t_ = s.Get(1).Body",
  "\t_ = items[0].Name",
  "\t_ = s.v.(*Conn).Close",
  "\t_ = (s).Name",
  "\t_ = http.Get",
  "\t_ = Map[int](items)",
  "\t_ = cfg.Config{Timeout: 1, Retries: 2}",
  "\t_ = []Point{{X: 1}, {Y: 2}}",
  '\t_ = map[string]Point{"a": {X: 1}}',
  "\t_ = &http.Client{Timeout: 0}",
  "}",
  "",
].join("\n");

test("goCursorAt reads bare names, selector chains and receiver expressions", () => {
  const bare = goCursorAt(cursorSource, at(cursorSource, "_ = s.cfg", "s"));
  assert.deepEqual([bare?.name, bare?.qualifier, bare?.complexQualifier], ["s", [], false]);
  const chain = goCursorAt(cursorSource, at(cursorSource, "s.cfg.Timeout", "Timeout"));
  assert.deepEqual([chain?.name, chain?.qualifier, chain?.line], ["Timeout", ["s", "cfg"], 13]);
  const receivers: [string, string, string][] = [
    ["s.Get(1).Body", "Body", "s.Get(1)"],
    ["items[0].Name", "Name", "items[0]"],
    ["s.v.(*Conn).Close", "Close", "s.v.(*Conn)"],
    ["(s).Name", "Name", "(s)"],
  ];
  for (const [snippet, word, expr] of receivers) {
    const cursor = goCursorAt(cursorSource, at(cursorSource, snippet, word));
    assert.deepEqual([cursor?.name, cursor?.complexQualifier, cursor?.qualifierExpr], [word, true, expr], snippet);
  }
  // A caret right after a word before "." still names that word.
  const caret = cursorSource.indexOf("_ = s.cfg") + 5;
  assert.equal(goCursorAt(cursorSource, caret)?.name, "s");
  assert.equal(goCursorAt(cursorSource, cursorSource.indexOf("func run") + 2), null);
});

test("goCursorAt flags import specs, comments, strings, calls and declarations", () => {
  const path = goCursorAt(cursorSource, at(cursorSource, '"net/http"', "http"));
  assert.equal(path?.importSpec?.path, "net/http");
  assert.equal(path?.inCommentOrString, false);
  const alias = goCursorAt(cursorSource, at(cursorSource, "cfg \"example", "cfg"));
  assert.equal(alias?.importSpec?.path, "example.com/app/internal/config");
  const comment = goCursorAt(cursorSource, at(cursorSource, "mentions Name", "Name"));
  assert.deepEqual([comment?.name, comment?.inCommentOrString], ["Name", true]);
  const string = goCursorAt(cursorSource, at(cursorSource, "s.Name in a string", "Name"));
  assert.deepEqual([string?.name, string?.inCommentOrString], ["Name", true]);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "s.Get(1)", "Get"))?.isCall, true);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "Map[int](items)", "Map"))?.isCall, true);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "_ = http.Get", "Get"))?.isCall, false);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "func run", "run"))?.isDeclarationSite, true);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "{ X, Y int }", "Y"))?.isDeclarationSite, true);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "_ = s.cfg", "s"))?.isDeclarationSite, false);
  assert.equal(goCursorAt(cursorSource, at(cursorSource, "run(s *Server", "s"))?.isDeclarationSite, true);
});

test("goCursorAt reports the literal type of composite literal keys", () => {
  const keys: [string, string, string | undefined][] = [
    ["{Timeout: 1", "Timeout", "cfg.Config"],
    ["Retries: 2", "Retries", "cfg.Config"],
    ["{{X: 1}", "X", "Point"],
    ["{Y: 2}", "Y", "Point"],
    ['{"a": {X', "X", "Point"],
    ["Client{Timeout", "Timeout", "http.Client"],
  ];
  for (const [snippet, word, type] of keys) {
    assert.equal(goCursorAt(cursorSource, at(cursorSource, snippet, word))?.compositeType, type, snippet);
  }
  // Labels at the start of a block are not literal keys.
  const block = "package p\n\nfunc f() {\n\tif ok {\n\touter:\n\t\tfor {\n\t\t\tbreak outer\n\t\t}\n\t}\n}\n";
  assert.equal(goCursorAt(block, at(block, "outer:", "outer"))?.compositeType, undefined);
});

const bindSource = [
  "package main",
  "",
  "func newRedisClient(ctx context.Context, rcfg cfg.RedisConfig, readTimeout, writeTimeout time.Duration) (cli Client, err error) {",
  "\tv, err := fetch(ctx)",
  "\ta, b := 1, rcfg",
  "\tlog.Println(a, err)",
  "\tif err := check(v); err != nil {",
  "\t\treturn nil, err",
  "\t} else if n := len(v); n > 0 {",
  "\t\t_ = err",
  "\t} else {",
  "\t\t_ = n + a",
  "\t}",
  "\tfor i, item := range items {",
  "\t\t_ = item",
  "\t}",
  "\tfor j := 0; j < 3; j++ {",
  "\t\t_ = j",
  "\t}",
  "\t{",
  "\t\ta := a + 1",
  "\t\t_ = a",
  "\t}",
  "\t_ = a",
  "\tc, err := more()",
  "\t_ = b + c",
  "\treturn",
  "}",
  "",
].join("\n");

test("findGoBinding resolves params, results and multi-value declarations", () => {
  // On its declaring identifier a binding resolves to itself.
  const read = findGoBinding(bindSource, "readTimeout", at(bindSource, "readTimeout, write", "readTimeout"));
  assert.deepEqual([read?.kind, read?.typeExpr, read?.line], ["param", "time.Duration", 3]);
  // Parameters are not visible inside the signature itself.
  assert.equal(findGoBinding(bindSource, "readTimeout", at(bindSource, "writeTimeout time", "writeTimeout")), null);
  const write = findGoBinding(bindSource, "writeTimeout", at(bindSource, "writeTimeout time", "writeTimeout"));
  assert.equal(write?.typeExpr, "time.Duration");
  assert.deepEqual(
    [findGoBinding(bindSource, "rcfg", at(bindSource, "1, rcfg", "rcfg"))?.typeExpr],
    ["cfg.RedisConfig"],
  );
  const result = findGoBinding(bindSource, "cli", at(bindSource, "(cli Client", "cli"));
  assert.deepEqual([result?.kind, result?.typeExpr], ["result", "Client"]);
  // err is a named result: "v, err := fetch(ctx)" only declares v.
  const v = findGoBinding(bindSource, "v", at(bindSource, "check(v)", "v"));
  assert.deepEqual([v?.kind, v?.initExpr, v?.initIndex, v?.line], ["short", "fetch(ctx)", 0, 4]);
  assert.equal(findGoBinding(bindSource, "err", at(bindSource, "Println(a, err)", "err"))?.kind, "result");
  const b = findGoBinding(bindSource, "b", at(bindSource, "_ = b + c", "b"));
  assert.deepEqual([b?.initExpr, b?.initIndex], ["rcfg", undefined]);
  // A call is not a declaration: "a" still points at "a, b := 1, rcfg".
  assert.equal(findGoBinding(bindSource, "a", at(bindSource, "Println(a", "a"))?.line, 5);
  const c = findGoBinding(bindSource, "c", at(bindSource, "b + c", "c"));
  assert.deepEqual([c?.line, c?.initExpr, c?.initIndex], [25, "more()", 0]);
});

test("findGoBinding follows block scoping, if/else init and loops", () => {
  const line = (snippet: string, word: string, name = word) =>
    findGoBinding(bindSource, name, at(bindSource, snippet, word))?.line ?? null;
  // The if-init err shadows the named result in every branch.
  assert.equal(line("return nil, err", "err"), 7);
  assert.equal(line("\t\t_ = err", "err"), 7);
  assert.equal(line("_ = n + a", "n"), 9);
  // Inside the block the new a is visible, except in its own initializer.
  assert.equal(line("_ = a\n\t}", "a"), 21);
  assert.equal(findGoBinding(bindSource, "a", at(bindSource, "a := a + 1", "a + 1"))?.line, 5);
  assert.equal(line("\t_ = a\n\tc, err", "a"), 5);
  const item = findGoBinding(bindSource, "item", at(bindSource, "_ = item", "item"));
  assert.deepEqual([item?.kind, item?.rangeRole, item?.initExpr], ["range", "value", "items"]);
  const i = findGoBinding(bindSource, "i", at(bindSource, "for i, item", "i"));
  assert.deepEqual([i?.kind, i?.rangeRole], ["range", "key"]);
  const j = findGoBinding(bindSource, "j", at(bindSource, "_ = j", "j"));
  assert.deepEqual([j?.kind, j?.initExpr], ["short", "0"]);
  // Loop and if variables end with their statement.
  assert.equal(findGoBinding(bindSource, "j", at(bindSource, "_ = b + c", "b")), null);
  assert.equal(findGoBinding(bindSource, "n", at(bindSource, "_ = b + c", "b")), null);
  // c, err := more() declares c and assigns the named result err.
  assert.equal(line("_ = b + c", "c"), 25);
  assert.equal(findGoBinding(bindSource, "err", bindSource.indexOf("c, err := more()") + 4)?.kind, "result");
});

const flowSource = [
  "package main",
  "",
  "func handle(x any, ch chan int) {",
  "\tswitch v := x.(type) {",
  "\tcase *Conn:",
  "\t\t_ = v",
  "\tcase int, string:",
  "\t\t_ = v",
  "\tdefault:",
  "\t\t_ = v",
  "\t}",
  "\tselect {",
  "\tcase n, ok := <-ch:",
  "\t\t_ = n || ok",
  "\t}",
  "\tswitch y := compute(); y {",
  "\tcase 1:",
  "\t\t_ = y",
  "\t}",
  "outer:",
  "\tfor {",
  "\t\tbreak outer",
  "\t}",
  "\ttype local struct{ n int }",
  "\tconst (",
  "\t\tA Kind = iota",
  "\t\tB",
  "\t)",
  "\tvar w, z int = 1, 2",
  "\tf := func(p int) int { return p + w }",
  "\t_ = f",
  "\tgo func() { _ = z }()",
  "\tvar outer local",
  "}",
  "",
  "var handler = func(rw http.ResponseWriter) { rw.WriteHeader(200) }",
  "",
].join("\n");

test("findGoBinding handles switch, select, labels, local decls and closures", () => {
  const find = (snippet: string, word: string, occurrence = 0, name = word) =>
    findGoBinding(flowSource, name, at(flowSource, snippet, word, occurrence));
  const conn = find("_ = v", "v", 0);
  assert.deepEqual([conn?.kind, conn?.typeExpr, conn?.initExpr, conn?.line], ["typeSwitch", "*Conn", "x", 4]);
  assert.deepEqual([find("_ = v", "v", 1)?.typeExpr, find("_ = v", "v", 1)?.initExpr], [undefined, "x"]);
  assert.equal(find("_ = v", "v", 2)?.typeExpr, undefined);
  assert.deepEqual([find("switch v", "v")?.kind, find("switch v", "v")?.typeExpr], ["typeSwitch", undefined]);
  const n = find("_ = n", "n");
  assert.deepEqual([n?.kind, n?.initExpr, n?.initIndex], ["short", "<-ch", 0]);
  assert.equal(find("|| ok", "ok")?.initIndex, 1);
  assert.equal(find("_ = y", "y")?.initExpr, "compute()");
  // break names the label; the later variable called outer is not visible there.
  assert.deepEqual([find("break outer", "outer")?.kind, find("break outer", "outer")?.line], ["label", 20]);
  assert.equal(find("var outer local", "local")?.kind, "type");
  assert.equal(find("var outer local", "local")?.typeExpr, "struct{ n int }");
  const b = find("\t\tB", "B");
  assert.deepEqual([b?.kind, b?.typeExpr, b?.initExpr], ["const", "Kind", "iota"]);
  assert.deepEqual([find("p + w", "w")?.typeExpr, find("p + w", "w")?.initExpr], ["int", "1"]);
  assert.deepEqual([find("p + w", "p")?.kind, find("p + w", "p")?.typeExpr], ["param", "int"]);
  assert.equal(find("_ = z", "z")?.initExpr, "2");
  assert.equal(find("_ = f", "f", 0, "p"), null);
  const rw = find("rw.WriteHeader", "rw");
  assert.deepEqual([rw?.kind, rw?.typeExpr], ["param", "http.ResponseWriter"]);
  assert.equal(enclosingGoFunc(flowSource, at(flowSource, "rw.WriteHeader", "rw"))?.name, "handler");
});

test("fields and func type parameters are not variables", () => {
  const source = [
    "package p",
    "",
    "func f(fn, n int) {",
    "\targs := struct{ fn, n int }{fn, n}",
    "\tvar cb func(n int) error",
    "\ttype pair struct {",
    "\t\tfn int",
    "\t}",
    "\t_, _, _ = args, cb, pair{}",
    "}",
    "",
  ].join("\n");
  assert.equal(findGoBinding(source, "fn", at(source, "struct{ fn", "fn")), null);
  assert.equal(findGoBinding(source, "n", at(source, "(n int) error", "n")), null);
  assert.equal(findGoBinding(source, "fn", at(source, "\t\tfn int", "fn")), null);
  assert.equal(goCursorAt(source, at(source, "\t\tfn int", "fn"))?.isDeclarationSite, true);
  // The literal values still name the parameters.
  assert.equal(findGoBinding(source, "fn", at(source, "{fn, n}", "fn"))?.kind, "param");
});

test("enclosingGoFunc reports receivers, including generic ones", () => {
  const source = [
    "package list",
    "",
    "func (l *List[T]) Push(v T) {",
    "\t_ = v",
    "}",
    "",
    "func (Server) Name() string { return \"\" }",
    "",
  ].join("\n");
  const push = enclosingGoFunc(source, at(source, "_ = v", "v"));
  assert.deepEqual(
    [push?.name, push?.line, push?.receiver],
    ["Push", 3, { name: "l", typeExpr: "*List[T]", baseType: "List" }],
  );
  assert.equal(source.slice(push?.bodyFrom, push?.bodyTo), "{\n\t_ = v\n}");
  assert.deepEqual(enclosingGoFunc(source, at(source, "Name()", "Name"))?.receiver, { typeExpr: "Server", baseType: "Server" });
  assert.equal(enclosingGoFunc(source, 3), null);
  const t = findGoBinding(source, "T", at(source, "v T", "T"));
  assert.equal(t?.kind, "type");
});

test("goTypeBase and goElemType", () => {
  assert.deepEqual(goTypeBase("*http.Client"), { pkg: "http", name: "Client", pointer: true });
  assert.deepEqual(goTypeBase("List[int]"), { name: "List", pointer: false });
  assert.deepEqual(goTypeBase("(*pkg.T)"), { pkg: "pkg", name: "T", pointer: true });
  for (const type of ["error", "string", "[]T", "map[string]T", "func()", "chan T", "struct{}", "interface{}"]) {
    assert.equal(goTypeBase(type), null, type);
  }
  const elems: [string, "key" | "value" | "index", string | null][] = [
    ["[]*Item", "value", "*Item"],
    ["[]*Item", "key", "int"],
    ["[4]byte", "index", "byte"],
    ["*[4]T", "value", "T"],
    ["map[string][]int", "key", "string"],
    ["map[string][]int", "value", "[]int"],
    ["map[K]V", "index", "V"],
    ["string", "value", "rune"],
    ["string", "index", "byte"],
    ["chan *Job", "key", "*Job"],
    ["<-chan error", "key", "error"],
    ["...string", "index", "string"],
    ["int", "key", "int"],
    ["iter.Seq2[string, *Node]", "value", "*Node"],
    ["func(yield func(k K, v V) bool)", "key", "K"],
    ["*Client", "value", null],
  ];
  for (const [type, role, elem] of elems) assert.equal(goElemType(type, role), elem, type + " " + role);
});
