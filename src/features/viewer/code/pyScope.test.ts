import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzePy,
  cleanDocstring,
  enclosingPyClass,
  findPyBinding,
  parsePyImports,
  pyCursorAt,
  pyElemType,
  pyTupleElem,
  pyUnwrapType,
} from "./pyScope";

function at(text: string, needle: string, nth = 0, delta = 0): number {
  let index = -1;
  for (let i = 0; i <= nth; i++) {
    index = text.indexOf(needle, index + 1);
    if (index < 0) throw new Error("needle not found: " + needle);
  }
  return index + delta;
}

/** "kind@line:column" of the binding a use refers to. */
function bound(text: string, needle: string, nth = 0): string | null {
  const offset = at(text, needle, nth);
  const name = /^[A-Za-z_]\w*/.exec(text.slice(offset))![0];
  const binding = findPyBinding(analyzePy(text), name, offset);
  return binding ? binding.kind + "@" + binding.line + ":" + binding.column : null;
}

test("blanks comments and every string form", () => {
  const text = "a = rb'x#y' + f\"{b}\" + '''t\n#u''' # c 'd'\nz = 1\n";
  const { blank } = analyzePy(text);
  assert.equal(blank.split("\n")[0], "a = rb'   ' + f\"   \" + ''' ");
  assert.equal(blank.split("\n")[1], "  '''        ");
  assert.equal(blank.split("\n")[2], "z = 1");
  assert.equal(pyCursorAt(text, at(text, "b}"))?.inCommentOrString, true);
  assert.equal(pyCursorAt(text, at(text, "d'"))?.inCommentOrString, true);
  assert.equal(pyCursorAt(text, at(text, "z"))?.inCommentOrString, false);
});

test("cursor: attribute chains, calls, keyword arguments, import references", () => {
  const text = "import a.b.c as d\nfrom ..pkg.mod import (x as y, z)\nos.path.join(p)\nf(1)[0].attr\nclient.get(url=u)\n";
  const chain = pyCursorAt(text, at(text, "join"))!;
  assert.deepEqual([chain.qualifier, chain.complexQualifier, chain.isCall], [["os", "path"], false, true]);
  const complex = pyCursorAt(text, at(text, "attr"))!;
  assert.deepEqual([complex.complexQualifier, complex.qualifierExpr], [true, "f(1)[0]"]);
  const keyword = pyCursorAt(text, at(text, "url"))!;
  assert.equal(keyword.keywordOf, "client.get");
  const segment = pyCursorAt(text, at(text, "b.c"))!.importRef!;
  assert.deepEqual([segment.module, segment.level], ["a.b", 0]);
  const alias = pyCursorAt(text, at(text, "d\n"))!.importRef!;
  assert.equal(alias.module, "a.b.c");
  const name = pyCursorAt(text, at(text, "x as"))!.importRef!;
  assert.deepEqual([name.module, name.level, name.name], ["pkg.mod", 2, "x"]);
  const imports = parsePyImports(text).map((spec) => spec.bound + "=" + spec.kind + ":" + spec.module + "/" + spec.level + "/" + (spec.name ?? ""));
  assert.deepEqual(imports, ["d=import:a.b.c/0/", "y=from:pkg.mod/2/x", "z=from:pkg.mod/2/z"]);
});

test("scopes: params, for, with, except, walrus, comprehension, lambda, match", () => {
  const text = [
    "def f(a, /, b: int = 0, *args, c, **kw):",          // 1
    "    for i, (j, k) in pairs:",                         // 2
    "        print(a, b, args, c, kw, i, j, k)",          // 3
    "    with open(p) as fh, lock() as (x, y):",          // 4
    "        fh, x, y",                                    // 5
    "    try:",                                            // 6
    "        pass",                                        // 7
    "    except ValueError as err:",                       // 8
    "        err",                                         // 9
    "    if (n := len(a)) > 1:",                           // 10
    "        n",                                           // 11
    "    sq = [v * v for v in range(n) if v]",            // 12
    "    g = lambda q, r=1: q + r + v",                   // 13
    "    match cmd:",                                      // 14
    "        case Point(x=0, y=yy) | [yy, *rest]:",       // 15
    "            yy, rest",                                // 16
    "    any(w for w in a if (hit := w))",                // 17
    "    hit",                                             // 18
    "",
  ].join("\n");
  assert.equal(bound(text, "a, b,"), "param@1:7");
  assert.equal(bound(text, "b, args"), "param@1:13");
  assert.equal(bound(text, "args, c"), "param@1:26");
  assert.equal(bound(text, "c, kw"), "param@1:32");
  assert.equal(bound(text, "kw, i"), "param@1:37");
  assert.equal(bound(text, "i, j, k)"), "for@2:9");
  assert.equal(bound(text, "k)", 1), "for@2:16");
  assert.equal(bound(text, "fh, x"), "with@4:21");
  assert.equal(bound(text, "y\n"), "with@4:39");
  assert.equal(bound(text, "err\n"), "except@8:26");
  assert.equal(bound(text, "n\n"), "walrus@10:9");
  assert.equal(bound(text, "v * v"), "comprehension@12:21");
  // The comprehension variable does not leak; the lambda's v is a free name.
  assert.equal(bound(text, "v\n"), null);
  assert.equal(bound(text, "q + r"), "param@13:16");
  assert.equal(bound(text, "yy, rest"), "match@15:34");
  assert.equal(bound(text, "rest\n"), "match@15:39");
  // A walrus inside a comprehension binds in the enclosing function.
  assert.equal(bound(text, "hit\n"), "walrus@17:26");
  const analysis = analyzePy(text);
  const params = analysis.scopes.find((scope) => scope.name === "f")!.bindings.filter((b) => b.kind === "param");
  assert.deepEqual(params.map((p) => p.name + ":" + (p.typeExpr ?? "")), ["a:", "b:int", "args:tuple", "c:", "kw:dict"]);
});

test("class scope, self attributes, global and nonlocal", () => {
  const text = [
    "LIMIT = 1",
    "class A(Base, metaclass=Meta):",
    "    LIMIT = 2",
    "    size: int",
    "    def __init__(self, client: Client):",
    "        self.client = client",
    "        self.items: list[str] = []",
    "    def run(self):",
    "        return LIMIT, self.client",
    "    use = LIMIT",
    "def outer():",
    "    count = 0",
    "    def inner():",
    "        nonlocal count",
    "        global LIMIT",
    "        count, LIMIT",
    "",
  ].join("\n");
  assert.equal(bound(text, "LIMIT, self"), "var@1:1");
  assert.equal(bound(text, "LIMIT\ndef"), "var@3:5");
  assert.equal(bound(text, "count, LIMIT"), "var@12:5");
  assert.equal(bound(text, "LIMIT\n", 2), "var@1:1");
  const analysis = analyzePy(text);
  const cls = analysis.scopes.find((scope) => scope.kind === "class")!;
  assert.deepEqual(cls.bases, ["Base"]);
  assert.deepEqual(cls.attrs!.map((attr) => attr.name + ":" + (attr.typeExpr ?? "") + "=" + (attr.initExpr ?? "")), ["client:=client", "items:list[str]=[]"]);
  assert.deepEqual(cls.bindings.map((b) => b.name + ":" + (b.typeExpr ?? "")), ["LIMIT:int", "size:int", "__init__:", "run:", "use:"]);
  const self = findPyBinding(analysis, "self", at(text, "self.client", 1))!;
  assert.equal(self.ofClass, cls);
  assert.equal(enclosingPyClass(analysis, at(text, "self.client", 1))?.method?.name, "run");
});

test("type text helpers", () => {
  assert.equal(pyUnwrapType("Optional[Client]"), "Client");
  assert.equal(pyUnwrapType("'Client | None'"), "Client");
  assert.equal(pyUnwrapType("typing.Union[None, pkg.Client]"), "pkg.Client");
  assert.equal(pyUnwrapType("Annotated[Final[int], 'meta']"), "int");
  assert.equal(pyElemType("list[Item]"), "Item");
  assert.equal(pyElemType("Optional[Sequence[Item]]"), "Item");
  assert.equal(pyElemType("dict[str, Item]"), "str");
  assert.equal(pyTupleElem("tuple[int, Item]", 1), "Item");
  assert.equal(pyTupleElem("tuple[Item, ...]", 3), "Item");
  assert.equal(cleanDocstring("Summary.\n\n    Details here.\n      Indented.\n    "), "Summary.\n\nDetails here.\n  Indented.");
});

test("docstrings, decorators and signatures", () => {
  const text = '"""Module."""\n@dataclass(frozen=True)\nclass P:\n    """A point."""\n    x: int\n\n@property\nasync def size(self) -> int:  # trailing\n    r"""Raw \\d doc."""\n';
  const analysis = analyzePy(text);
  assert.equal(analysis.doc, "Module.");
  const [cls, fn] = analysis.module.bindings;
  assert.deepEqual([cls.signature, cls.doc, cls.decorators], ["class P", "A point.", ["dataclass"]]);
  assert.deepEqual([fn.signature, fn.returns, fn.doc, fn.decorators], ["async def size(self) -> int", "int", "Raw \\d doc.", ["property"]]);
});

test("PEP 695 type parameters keep parameters and bases", () => {
  const text = "def g[T](x: T) -> T:\n    return x\nclass C[T](Base):\n    pass\n";
  assert.equal(bound(text, "x\n"), "param@1:10");
  const cls = analyzePy(text).module.bindings.find((binding) => binding.name === "C");
  assert.deepEqual(cls?.scope?.bases, ["Base"]);
});

test("match and case are plain names outside a header", () => {
  const text = "match = find()\ncase = 1\nprint(match, case)\nmatch match:\n    case case:\n        pass\n";
  assert.equal(bound(text, "match, case"), "var@1:1");
  assert.equal(bound(text, "case)"), "var@2:1");
});
