import { test } from "node:test";
import assert from "node:assert/strict";
import type { PyImportResolution, PyNameResolution, PySymbolHit } from "@/types";
import type { DefinitionResult } from "../provider/definitionProvider";
import { createPyResolver } from "./pyResolve";
import type { PyNavDeps } from "./pyResolve";

// A tiny in-memory module index standing in for the native side. Owner
// queries follow same-world bases like the Rust index; names resolve through
// an explicit per-file table.

interface FakeDecl {
  name: string;
  path: string;
  line: number;
  kind: string;
  column?: number;
  owner?: string;
  signature?: string;
  typeExpr?: string;
  doc?: string;
  bases?: string[];
  decorators?: string[];
}

interface FakeWorld {
  /** "level:module" (or plain module for level 0) -> file or package dir. */
  modules: Record<string, { path?: string; dir?: string; external?: boolean }>;
  decls: FakeDecl[];
  /** file -> name -> module key or "decl:<path>:<name>". */
  names?: Record<string, Record<string, string>>;
  search?: (pattern: string) => { path: string; line: number; column: number; preview: string; relPath: string }[];
  roots?: string[];
}

function toHit(decl: FakeDecl): PySymbolHit {
  return {
    path: decl.path,
    line: decl.line,
    column: decl.column ?? 1,
    preview: decl.signature ?? decl.name,
    kind: decl.kind,
    owner: decl.owner ?? null,
    signature: decl.signature ?? null,
    typeExpr: decl.typeExpr ?? null,
    doc: decl.doc ?? null,
    decorators: decl.decorators ?? [],
    bases: decl.bases ?? [],
  };
}

function inTarget(decl: FakeDecl, path: string): boolean {
  return decl.path === path || decl.path.slice(0, decl.path.lastIndexOf("/")) === path;
}

function fakeDeps(world: FakeWorld): { deps: PyNavDeps; calls: string[] } {
  const calls: string[] = [];
  const resolution = (key: string, module: string): PyImportResolution => {
    const known = world.modules[key];
    return { path: known?.path ?? null, dir: known?.dir ?? null, external: known?.external ?? false, module };
  };
  const members = (owner: string, name: string, seen: Set<string>): FakeDecl[] => {
    if (seen.has(owner)) return [];
    seen.add(owner);
    const own = world.decls.filter((decl) => decl.owner === owner && decl.name === name);
    if (own.length > 0) return own;
    const cls = world.decls.find((decl) => decl.kind === "class" && decl.name === owner);
    for (const base of cls?.bases ?? []) {
      const found = members(base, name, seen);
      if (found.length > 0) return found;
    }
    return [];
  };
  const deps: PyNavDeps = {
    async resolveImport(module, level) {
      calls.push("resolveImport " + level + " " + module);
      return resolution(level > 0 ? level + ":" + module : module, module);
    },
    async findSymbols(path, name, options) {
      calls.push("findSymbols " + path + " " + name + (options.owner ? " owner=" + options.owner : ""));
      if (options.owner) {
        return members(options.owner, name, new Set()).map(toHit);
      }
      return world.decls.filter((decl) => !decl.owner && decl.name === name && inTarget(decl, path)).map(toHit);
    },
    async resolveName(name, fromFile): Promise<PyNameResolution> {
      calls.push("resolveName " + name + " " + fromFile);
      const entry = world.names?.[fromFile]?.[name];
      if (!entry) return { module: null, symbols: [] };
      if (entry.startsWith("decl:")) {
        const [, path, declName] = entry.split(":");
        return { module: null, symbols: world.decls.filter((decl) => decl.path === path && decl.name === declName && !decl.owner).map(toHit) };
      }
      return { module: resolution(entry, entry), symbols: [] };
    },
    async searchWorkspace(pattern) {
      calls.push("search " + pattern);
      return world.search?.(pattern) ?? [];
    },
    workspaceRoots: world.roots ?? ["/ws"],
  };
  return { deps, calls };
}

/** Offset of the nth (0-based) occurrence of needle, plus delta. */
function at(text: string, needle: string, nth = 0, delta = 0): number {
  let index = -1;
  for (let i = 0; i <= nth; i++) {
    index = text.indexOf(needle, index + 1);
    if (index < 0) throw new Error("needle not found: " + needle);
  }
  return index + delta;
}

function first(result: DefinitionResult) {
  assert.equal(result.kind, "locations");
  return result.kind === "locations" ? result.locations[0] : undefined!;
}

const PATH = "/ws/app/main.py";

test("locals: parameter, self attribute from __init__, docstring hover", async () => {
  const text = [
    "class Store:",
    '    """Keeps things."""',
    "    def __init__(self, path: str, *items, **opts):",
    "        self.path = path",
    "        self.count = 0",
    "",
    "    def load(self, retries: int = 3) -> dict:",
    '        """Load the store.',
    "",
    "        Returns the parsed data.",
    '        """',
    "        print(self.path, retries, items_missing)",
    "        return {}",
    "",
  ].join("\n");
  const { deps } = fakeDeps({ modules: {}, decls: [] });
  const resolver = createPyResolver(deps);
  const attr = first(await resolver.definition({ path: PATH, text, offset: at(text, "self.path,", 0, 6) }));
  assert.deepEqual([attr.line, attr.column, attr.kind], [4, 14, "attribute"]);
  const param = await resolver.hover({ path: PATH, text, offset: at(text, "retries,") });
  assert.equal(param?.signature, "param retries: int = 3");
  const star = await resolver.hover({ path: PATH, text, offset: at(text, "items") });
  assert.equal(star?.signature, "param *items");
  const doc = await resolver.hover({ path: PATH, text, offset: at(text, "load") });
  assert.equal(doc?.signature, "def load(self, retries: int = 3) -> dict");
  assert.equal(doc?.doc, "Load the store.\n\nReturns the parsed data.");
  assert.equal(doc?.location?.detail, "app/main.py:7");
  const self = await resolver.hover({ path: PATH, text, offset: at(text, "self.count", 0, 1) });
  assert.equal(self?.signature, "param self: Store");
});

test("dataclass field through a parameter annotation and an imported class", async () => {
  const text = "from .models import Config\n\ndef run(cfg: Config):\n    return cfg.retries\n";
  const { deps } = fakeDeps({
    modules: { "1:models": { path: "/ws/app/models.py" } },
    decls: [
      { name: "Config", path: "/ws/app/models.py", line: 4, kind: "class", signature: "class Config", decorators: ["dataclass"] },
      { name: "retries", path: "/ws/app/models.py", line: 6, column: 5, kind: "attribute", owner: "Config", signature: "retries: int = 3", typeExpr: "int" },
    ],
  });
  const resolver = createPyResolver(deps);
  const field = first(await resolver.definition({ path: PATH, text, offset: at(text, "retries") }));
  assert.deepEqual([field.path, field.line, field.column, field.kind], ["/ws/app/models.py", 6, 5, "attribute"]);
  const hover = await resolver.hover({ path: PATH, text, offset: at(text, "retries") });
  assert.equal(hover?.signature, "attribute retries: int = 3");
  const cls = first(await resolver.definition({ path: PATH, text, offset: at(text, "Config", 1) }));
  assert.deepEqual([cls.path, cls.line], ["/ws/app/models.py", 4]);
  // The import line itself jumps to the declaration too.
  const fromImport = first(await resolver.definition({ path: PATH, text, offset: at(text, "Config") }));
  assert.equal(fromImport.line, 4);
});

test("re-exported class, constructor call, return annotation and Optional parameter", async () => {
  const text = [
    "from typing import Optional",
    "from pkg import Client, make_client",
    "",
    "c = Client()",
    "c.get",
    "x = make_client()",
    "x.get",
    "def use(o: Optional[Client] = None, l: 'Client | None' = None):",
    "    o.get",
    "    l.get",
    "",
  ].join("\n");
  const { deps, calls } = fakeDeps({
    modules: { pkg: { dir: "/ws/pkg" } },
    decls: [
      { name: "Client", path: "/ws/pkg/client.py", line: 10, kind: "class", signature: "class Client(Base)", bases: ["Base"] },
      { name: "make_client", path: "/ws/pkg/factory.py", line: 3, kind: "function", signature: "def make_client() -> Client", typeExpr: "Client" },
      { name: "get", path: "/ws/pkg/base.py", line: 20, column: 9, kind: "function", owner: "Base", signature: "def get(self, url: str) -> Response", doc: "Send a GET." },
      { name: "Base", path: "/ws/pkg/base.py", line: 2, kind: "class" },
    ],
    names: { "/ws/pkg/factory.py": { Client: "decl:/ws/pkg/client.py:Client" } },
  });
  const resolver = createPyResolver(deps);
  for (const nth of [0, 1, 2, 3]) {
    const get = first(await resolver.definition({ path: PATH, text, offset: at(text, ".get", nth, 1) }));
    assert.deepEqual([get.path, get.line, get.kind], ["/ws/pkg/base.py", 20, "method"], "get #" + nth);
  }
  assert.ok(calls.includes("findSymbols /ws/pkg/client.py get owner=Client"));
  const hover = await resolver.hover({ path: PATH, text, offset: at(text, ".get", 0, 1) });
  assert.equal(hover?.doc, "Send a GET.");
  assert.equal(hover?.location?.detail, "pkg/base.py:20");
});

test("module attribute chains: os.path.join and from . import sibling", async () => {
  const text = "import os\nfrom . import sibling\nimport pkg.sub as ps\n\nos.path.join('a')\nsibling.helper()\nps.thing\n";
  const { deps } = fakeDeps({
    modules: {
      os: { path: "/usr/lib/python3.12/os.py", external: true },
      posixpath: { path: "/usr/lib/python3.12/posixpath.py", external: true },
      "1:": { dir: "/ws/app" },
      "1:sibling": { path: "/ws/app/sibling.py" },
      "pkg.sub": { path: "/ws/pkg/sub.py" },
    },
    decls: [
      { name: "join", path: "/usr/lib/python3.12/posixpath.py", line: 71, kind: "function", signature: "def join(a, *p)" },
      { name: "helper", path: "/ws/app/sibling.py", line: 2, kind: "function", signature: "def helper() -> None" },
      { name: "thing", path: "/ws/pkg/sub.py", line: 9, kind: "variable", signature: "thing = 1" },
    ],
  });
  const resolver = createPyResolver(deps);
  const join = first(await resolver.definition({ path: PATH, text, offset: at(text, "join") }));
  assert.deepEqual([join.path, join.line, join.external, join.detail], ["/usr/lib/python3.12/posixpath.py", 71, true, "posixpath · posixpath.py:71"]);
  const os = first(await resolver.definition({ path: PATH, text, offset: at(text, "os.path") }));
  assert.deepEqual([os.path, os.kind], ["/usr/lib/python3.12/os.py", "module"]);
  const helper = first(await resolver.definition({ path: PATH, text, offset: at(text, "helper") }));
  assert.deepEqual([helper.path, helper.line], ["/ws/app/sibling.py", 2]);
  const sibling = first(await resolver.definition({ path: PATH, text, offset: at(text, "sibling", 1) }));
  assert.deepEqual([sibling.path, sibling.kind], ["/ws/app/sibling.py", "module"]);
  const thing = first(await resolver.definition({ path: PATH, text, offset: at(text, "thing") }));
  assert.equal(thing.line, 9);
  // A segment of an import statement opens that module.
  const pkg = first(await resolver.definition({ path: PATH, text, offset: at(text, "sub as") }));
  assert.equal(pkg.path, "/ws/pkg/sub.py");
});

test("iteration, unpacking, builtins and with targets", async () => {
  const text = [
    "from .models import Item, Session",
    "def f(items: list[Item], table: dict[str, Item]):",
    "    for item in items:",
    "        item.name",
    "    for i, it in enumerate(items):",
    "        it.name",
    "    for key, value in table.items():",
    "        value.name",
    "    with Session() as s:",
    "        s.query",
    "    n = len(items)",
    "    n.bit_length",
    "",
  ].join("\n");
  const { deps } = fakeDeps({
    modules: { "1:models": { path: "/ws/app/models.py" } },
    decls: [
      { name: "Item", path: "/ws/app/models.py", line: 1, kind: "class" },
      { name: "Session", path: "/ws/app/models.py", line: 10, kind: "class" },
      { name: "name", path: "/ws/app/models.py", line: 2, kind: "attribute", owner: "Item", typeExpr: "str" },
      { name: "query", path: "/ws/app/models.py", line: 12, kind: "function", owner: "Session" },
    ],
  });
  const resolver = createPyResolver(deps);
  for (const nth of [0, 1, 2]) {
    const name = first(await resolver.definition({ path: PATH, text, offset: at(text, ".name", nth, 1) }));
    assert.deepEqual([name.path, name.line], ["/ws/app/models.py", 2], "name #" + nth);
  }
  const query = first(await resolver.definition({ path: PATH, text, offset: at(text, "query") }));
  assert.equal(query.line, 12);
  const len = await resolver.hover({ path: PATH, text, offset: at(text, "len") });
  assert.equal(len?.signature, "len(obj, /) -> int");
  assert.equal(len?.location, undefined);
  assert.deepEqual(await resolver.definition({ path: PATH, text, offset: at(text, "len") }), { kind: "none" });
  // A builtin receiver has nothing to open and no name search either.
  assert.deepEqual(await resolver.definition({ path: PATH, text, offset: at(text, "bit_length") }), { kind: "none" });
  const n = await resolver.hover({ path: PATH, text, offset: at(text, "n.bit") });
  assert.equal(n?.signature, "var n: int");
});

test("local classes: bases, super(), classmethod cls(), keyword arguments", async () => {
  const text = [
    "class Base:",
    "    def save(self, force: bool = False) -> None: ...",
    "class User(Base):",
    "    def save(self, force=False):",
    "        super().save(force=force)",
    "        self.save",
    "    @classmethod",
    "    def create(cls) -> 'User':",
    "        return cls()",
    "u = User.create()",
    "u.save(force=True)",
    "Base().save",
    "",
  ].join("\n");
  const { deps } = fakeDeps({ modules: {}, decls: [] });
  const resolver = createPyResolver(deps);
  const viaSuper = first(await resolver.definition({ path: PATH, text, offset: at(text, "save(force", 0) }));
  assert.equal(viaSuper.line, 2);
  const own = first(await resolver.definition({ path: PATH, text, offset: at(text, "self.save", 0, 5) }));
  assert.equal(own.line, 4);
  const created = first(await resolver.definition({ path: PATH, text, offset: at(text, "u.save", 0, 2) }));
  assert.equal(created.line, 4);
  const inherited = first(await resolver.definition({ path: PATH, text, offset: at(text, "Base().save", 0, 7) }));
  assert.equal(inherited.line, 2);
  const keyword = first(await resolver.definition({ path: PATH, text, offset: at(text, "force=True") }));
  assert.deepEqual([keyword.line, keyword.kind], [4, "param"]);
});

test("class scope is not visible from methods", async () => {
  const text = "limit = 1\nclass A:\n    limit = 2\n    def f(self):\n        return limit\n";
  const { deps } = fakeDeps({ modules: {}, decls: [] });
  const resolver = createPyResolver(deps);
  const found = first(await resolver.definition({ path: PATH, text, offset: at(text, "limit", 2) }));
  assert.equal(found.line, 1);
});

test("star imports ask the saved file; unknown receivers fall back to approximate", async () => {
  const text = "from helpers import *\n\nrender()\nload_thing().refresh()\n";
  const { deps, calls } = fakeDeps({
    modules: {},
    decls: [{ name: "render", path: "/ws/helpers.py", line: 5, kind: "function", signature: "def render()" }],
    names: { [PATH]: { render: "decl:/ws/helpers.py:render" } },
    search: (pattern) =>
      pattern.includes("refresh")
        ? [{ path: "/ws/lib/cache.py", line: 30, column: 5, preview: "def refresh(self):", relPath: "lib/cache.py" }]
        : [],
  });
  const resolver = createPyResolver(deps);
  const render = first(await resolver.definition({ path: PATH, text, offset: at(text, "render") }));
  assert.deepEqual([render.path, render.line], ["/ws/helpers.py", 5]);
  // A hover never scans the workspace.
  assert.equal(await resolver.hover({ path: PATH, text, offset: at(text, "refresh") }), null);
  assert.ok(!calls.some((call) => call.startsWith("search")));
  const refresh = await resolver.definition({ path: PATH, text, offset: at(text, "refresh") });
  assert.equal(refresh.kind, "locations");
  if (refresh.kind === "locations") {
    assert.equal(refresh.approximate, true);
    assert.deepEqual([refresh.locations[0].path, refresh.locations[0].kind, refresh.locations[0].detail], ["/ws/lib/cache.py", "function", "lib/cache.py:30"]);
  }
});

test("comments, strings and keywords resolve to nothing; failing natives degrade", async () => {
  const text = "import json  # json here\ns = 'json'\nif json:\n    json.loads\n";
  const deps: PyNavDeps = {
    resolveImport: () => Promise.reject(new Error("missing command")),
    findSymbols: () => Promise.reject(new Error("missing command")),
    resolveName: () => Promise.reject(new Error("missing command")),
    searchWorkspace: async () => [],
    workspaceRoots: ["/ws"],
  };
  const resolver = createPyResolver(deps);
  assert.deepEqual(await resolver.definition({ path: PATH, text, offset: at(text, "json", 1) }), { kind: "none" });
  assert.deepEqual(await resolver.definition({ path: PATH, text, offset: at(text, "json", 2) }), { kind: "none" });
  assert.deepEqual(await resolver.definition({ path: PATH, text, offset: at(text, "if") }), { kind: "none" });
  // The import line is still a local answer when the module cannot be found.
  const local = first(await resolver.definition({ path: PATH, text, offset: at(text, "json", 3) }));
  assert.deepEqual([local.line, local.kind], [1, "import"]);
});
