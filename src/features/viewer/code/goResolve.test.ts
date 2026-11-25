import { test } from "node:test";
import assert from "node:assert/strict";
import type { GoPackageEntry, GoSymbolHit } from "@/types";
import { createGoResolver } from "./goResolve";
import type { GoDefinitionResult, GoLocation, GoNavDeps, GoResolverOptions } from "./goResolve";

// A tiny in-memory package index standing in for the native side. Owner
// queries promote members through same-directory embedded types, like the
// Rust index does; everything else is a plain filter.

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
  embedded?: boolean;
  platformMatch?: boolean;
}

interface FakeWorld {
  /** Import path -> package directory. */
  imports: Record<string, { dir: string; external?: boolean; packageName?: string }>;
  /** File on disk -> qualifier -> import path, for resolveQualifier. */
  fileImports?: Record<string, Record<string, string>>;
  decls: FakeDecl[];
  entries?: Record<string, GoPackageEntry>;
  search?: (pattern: string) => { path: string; line: number; column: number; preview: string; relPath: string }[];
  roots?: string[];
}

const MEMBER = new Set(["method", "field", "interfaceMethod"]);

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

function toHit(decl: FakeDecl): GoSymbolHit {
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
    embedded: decl.embedded ?? false,
    platformMatch: decl.platformMatch ?? true,
    test: decl.path.endsWith("_test.go"),
  };
}

function fakeDeps(world: FakeWorld): { deps: GoNavDeps; calls: string[] } {
  const calls: string[] = [];
  const inDir = (dir: string) => world.decls.filter((decl) => dirOf(decl.path) === dir);
  const members = (dir: string, owner: string, name: string, seen: Set<string>): FakeDecl[] => {
    if (seen.has(owner)) return [];
    seen.add(owner);
    const own = inDir(dir).filter((decl) => decl.owner === owner && MEMBER.has(decl.kind));
    const direct = own.filter((decl) => (name === "" ? decl.embedded : decl.name === name));
    const nested = own
      .filter((decl) => decl.embedded && decl.typeExpr && !decl.typeExpr.includes("."))
      .flatMap((decl) => members(dir, decl.typeExpr!.replace(/^\*/, ""), name, seen));
    return name === "" ? [...direct, ...nested] : direct.length > 0 ? direct : nested;
  };
  const resolve = (importPath: string) => {
    const known = world.imports[importPath];
    return {
      dir: known?.dir ?? null,
      external: known?.external ?? false,
      importPath,
      module: null,
      packageName: known?.packageName ?? (known ? importPath.split("/").pop() : null),
    };
  };
  const deps: GoNavDeps = {
    async resolveImport(importPath) {
      calls.push("resolveImport " + importPath);
      return resolve(importPath);
    },
    async resolveQualifier(qualifier, fromFile) {
      calls.push("resolveQualifier " + qualifier + " " + fromFile);
      const importPath = world.fileImports?.[fromFile]?.[qualifier];
      return importPath ? resolve(importPath) : null;
    },
    async findSymbols(dir, name, options) {
      calls.push("findSymbols " + dir + " " + JSON.stringify(name) + (options.owner ? " owner=" + options.owner : ""));
      if (options.owner !== undefined) return members(dir, options.owner, name, new Set()).map(toHit);
      return inDir(dir)
        .filter((decl) => decl.name === name && (decl.kind !== "method" || options.includeMethods))
        .filter((decl) => decl.kind !== "field" && decl.kind !== "interfaceMethod")
        .map(toHit);
    },
    async packageEntry(dir) {
      calls.push("packageEntry " + dir);
      return world.entries?.[dir] ?? null;
    },
    async searchWorkspace(pattern) {
      calls.push("search " + pattern);
      return world.search?.(pattern) ?? [];
    },
    workspaceRoots: world.roots ?? ["/ws"],
  };
  return { deps, calls };
}

/** Offset inside word, located through a snippet that contains it. */
function at(text: string, snippet: string, word: string): number {
  const start = text.indexOf(snippet);
  assert.ok(start >= 0, "snippet not found: " + snippet);
  const inner = snippet.indexOf(word);
  assert.ok(inner >= 0, "word not in snippet: " + word);
  return start + inner + 1;
}

function locations(result: GoDefinitionResult): GoLocation[] {
  assert.equal(result.kind, "locations", "expected locations, got none");
  return result.kind === "locations" ? result.locations : [];
}

function setup(world: FakeWorld, options?: GoResolverOptions) {
  const { deps, calls } = fakeDeps(world);
  return { resolver: createGoResolver(deps, options), calls };
}

const MAIN = "/ws/cmd/app/main.go";
const CFG = "/ws/internal/cfg";
const REDIS = "/mod/github.com/redis/go-redis/v9@v9.5.1";

const redisSource = [
  "package main",
  "",
  "import (",
  '\t"context"',
  '\t"time"',
  "",
  '\t"example.com/app/internal/cfg"',
  '\tgoredislib "github.com/redis/go-redis/v9"',
  ")",
  "",
  "func newRedisClient(ctx context.Context, rcfg cfg.RedisConfig, readTimeout, writeTimeout time.Duration) (goredislib.UniversalClient, error) {",
  "\tvar cli goredislib.UniversalClient",
  "\tif rcfg.Sentinel {",
  "\t\tsentinelPass := rcfg.SentinelPass",
  "\t\t_ = sentinelPass",
  "\t}",
  "\t_ = writeTimeout + readTimeout",
  "\treturn cli, nil",
  "}",
  "",
].join("\n");

/** cfg.RedisConfig declares SentinelPass itself, or promotes it from an embedded SentinelConfig. */
function redisWorld(promoted: boolean): FakeWorld {
  const sentinelPass = (path: string, line: number, owner: string): FakeDecl => ({
    name: "SentinelPass",
    path,
    line,
    column: 2,
    kind: "field",
    owner,
    typeExpr: "string",
    doc: "SentinelPass is the Sentinel password.",
  });
  return {
    imports: {
      context: { dir: "/goroot/src/context", external: true },
      time: { dir: "/goroot/src/time", external: true },
      "example.com/app/internal/cfg": { dir: CFG },
      "github.com/redis/go-redis/v9": { dir: REDIS, external: true, packageName: "redis" },
    },
    decls: [
      { name: "RedisConfig", path: CFG + "/cfg.go", line: 10, kind: "type", typeExpr: "struct", signature: "type RedisConfig struct" },
      { name: "Sentinel", path: CFG + "/cfg.go", line: 11, kind: "field", owner: "RedisConfig", typeExpr: "bool" },
      ...(promoted
        ? [
            { name: "SentinelConfig", path: CFG + "/cfg.go", line: 12, kind: "field", owner: "RedisConfig", typeExpr: "SentinelConfig", embedded: true },
            { name: "SentinelConfig", path: CFG + "/sentinel.go", line: 5, kind: "type", typeExpr: "struct" },
            sentinelPass(CFG + "/sentinel.go", 7, "SentinelConfig"),
          ]
        : [sentinelPass(CFG + "/cfg.go", 14, "RedisConfig")]),
      {
        name: "UniversalClient",
        path: REDIS + "/universal.go",
        line: 150,
        column: 6,
        kind: "type",
        typeExpr: "interface",
        signature: "type UniversalClient interface",
        doc: "UniversalClient is an abstract client.",
      },
    ],
  };
}

test("field of an imported struct through a param (rcfg.SentinelPass)", async () => {
  const { resolver, calls } = setup(redisWorld(false));
  const request = { path: MAIN, text: redisSource, offset: at(redisSource, "rcfg.SentinelPass", "SentinelPass") };
  const result = await resolver.definition(request);
  const [location] = locations(result);
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.equal(location.path, CFG + "/cfg.go");
  assert.equal(location.line, 14);
  assert.equal(location.kind, "field");
  assert.equal(location.external, false);
  assert.equal(location.detail, "internal/cfg/cfg.go:14");
  assert.ok(calls.includes("findSymbols " + CFG + ' "SentinelPass" owner=RedisConfig'), calls.join("\n"));
  const hover = await resolver.hover(request);
  assert.equal(hover?.signature, "field SentinelPass string");
  assert.equal(hover?.doc, "SentinelPass is the Sentinel password.");
  assert.equal(hover?.approximate, undefined);
});

test("field promoted through a struct embedded in the same package", async () => {
  const { resolver } = setup(redisWorld(true));
  const request = { path: MAIN, text: redisSource, offset: at(redisSource, "rcfg.SentinelPass", "SentinelPass") };
  const result = await resolver.definition(request);
  const [location] = locations(result);
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.equal(location.path, CFG + "/sentinel.go");
  assert.equal(location.line, 7);
  assert.equal(location.owner, "SentinelConfig");
});

test("aliased import resolves package members (goredislib.UniversalClient)", async () => {
  const { resolver } = setup(redisWorld(false));
  const request = { path: MAIN, text: redisSource, offset: at(redisSource, "var cli goredislib.UniversalClient", "UniversalClient") };
  const [location] = locations(await resolver.definition(request));
  assert.equal(location.path, REDIS + "/universal.go");
  assert.equal(location.kind, "type");
  assert.equal(location.external, true);
  assert.equal(location.detail, "github.com/redis/go-redis/v9 · universal.go:150");
  const hover = await resolver.hover(request);
  assert.equal(hover?.signature, "type UniversalClient interface");
  assert.equal(hover?.doc, "UniversalClient is an abstract client.");
});

test("grouped params share their type (readTimeout)", async () => {
  const { resolver, calls } = setup(redisWorld(false));
  const request = { path: MAIN, text: redisSource, offset: at(redisSource, "writeTimeout + readTimeout", "readTimeout") };
  const [location] = locations(await resolver.definition(request));
  assert.equal(location.path, MAIN);
  assert.equal(location.line, 11);
  assert.equal(location.kind, "param");
  assert.equal(location.column, redisSource.split("\n")[10].indexOf("readTimeout") + 1);
  assert.deepEqual(calls, []);
  const hover = await resolver.hover(request);
  assert.equal(hover?.signature, "param readTimeout time.Duration");
});

const RUN = "/ws/server/run.go";
const runSource = [
  "package server",
  "",
  'import "context"',
  "",
  "func (s *Server) Run(ctx context.Context) error {",
  "\terr := s.start(ctx)",
  "\tif err != nil {",
  "\t\treturn err",
  "\t}",
  "\t_ = s.cfg.Timeout",
  "\treturn nil",
  "}",
  "",
  "func (s *Server) start(ctx context.Context) error { return nil }",
  "",
].join("\n");

const serverWorld: FakeWorld = {
  imports: {
    context: { dir: "/goroot/src/context", external: true },
    "example.com/app/internal/config": { dir: "/ws/internal/config" },
  },
  fileImports: { "/ws/server/server.go": { config: "example.com/app/internal/config" } },
  decls: [
    { name: "Server", path: "/ws/server/server.go", line: 8, kind: "type", typeExpr: "struct" },
    { name: "cfg", path: "/ws/server/server.go", line: 9, kind: "field", owner: "Server", typeExpr: "*config.Config" },
    { name: "Config", path: "/ws/internal/config/config.go", line: 15, kind: "type", typeExpr: "struct" },
    {
      name: "Timeout",
      path: "/ws/internal/config/config.go",
      line: 20,
      kind: "field",
      owner: "Config",
      typeExpr: "time.Duration",
    },
  ],
};

test("locals, params and receivers resolve in the file without native calls", async () => {
  const { resolver, calls } = setup(serverWorld);
  const errUse = { path: RUN, text: runSource, offset: at(runSource, "return err", "err") };
  const [err] = locations(await resolver.definition(errUse));
  assert.deepEqual([err.path, err.line, err.kind], [RUN, 6, "var"]);
  const ctx = locations(await resolver.definition({ path: RUN, text: runSource, offset: at(runSource, "s.start(ctx)", "ctx") }))[0];
  assert.deepEqual([ctx.line, ctx.kind], [5, "param"]);
  const recv = locations(await resolver.definition({ path: RUN, text: runSource, offset: at(runSource, "_ = s.cfg", "s") }))[0];
  assert.deepEqual([recv.line, recv.kind], [5, "receiver"]);
  assert.deepEqual(calls, []);
  // Hover infers err from the result list of the method declared in this text.
  assert.equal((await resolver.hover(errUse))?.signature, "var err error");
  const ctxHover = await resolver.hover({ path: RUN, text: runSource, offset: at(runSource, "s.start(ctx)", "ctx") });
  assert.equal(ctxHover?.signature, "param ctx context.Context");
});

test("receiver field chain follows the declaring file's imports (s.cfg.Timeout)", async () => {
  const { resolver, calls } = setup(serverWorld);
  const request = { path: RUN, text: runSource, offset: at(runSource, "s.cfg.Timeout", "Timeout") };
  const result = await resolver.definition(request);
  const [location] = locations(result);
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.deepEqual([location.path, location.line, location.kind], ["/ws/internal/config/config.go", 20, "field"]);
  assert.ok(calls.includes("resolveQualifier config /ws/server/server.go"), calls.join("\n"));
  assert.ok(calls.length <= 4, calls.join("\n"));
  assert.equal((await resolver.hover(request))?.signature, "field Timeout time.Duration");
});

const HTTP = "/goroot/src/net/http";
const FETCH = "/ws/web/fetch.go";
const fetchSource = [
  "package web",
  "",
  'import "net/http"',
  "",
  "func fetch(url string) int {",
  "\tresp, err := http.Get(url)",
  "\tclient := &http.Client{}",
  "\tr2, _ := client.Get(url)",
  "\tr3, _ := client.Do(nil)",
  "\t_ = http.Client{Timeout: 0}",
  "\thelper()",
  "\t_, _, _, _ = resp, err, r2, r3",
  "\treturn len(url)",
  "}",
  "",
  "func helper() {}",
  "",
].join("\n");

const httpWorld: FakeWorld = {
  imports: {
    "net/http": { dir: HTTP, external: true },
    builtin: { dir: "/goroot/src/builtin", external: true },
  },
  entries: {
    [HTTP]: {
      path: HTTP + "/doc.go",
      line: 5,
      packageName: "http",
      doc: "Package http provides HTTP client and server implementations.",
    },
  },
  decls: [
    { name: "Client", path: HTTP + "/client.go", line: 58, kind: "type", typeExpr: "struct", signature: "type Client struct" },
    { name: "Timeout", path: HTTP + "/client.go", line: 106, kind: "field", owner: "Client", typeExpr: "time.Duration" },
    {
      name: "Get",
      path: HTTP + "/client.go",
      line: 450,
      kind: "func",
      signature: "func Get(url string) (resp *Response, err error)",
      typeExpr: "(resp *Response, err error)",
    },
    {
      name: "Get",
      path: HTTP + "/client.go",
      line: 470,
      kind: "method",
      owner: "Client",
      signature: "func (c *Client) Get(url string) (resp *Response, err error)",
      typeExpr: "(resp *Response, err error)",
    },
    {
      name: "Do",
      path: HTTP + "/client.go",
      line: 590,
      kind: "method",
      owner: "Client",
      signature: "func (c *Client) Do(req *Request) (*Response, error)",
      typeExpr: "(*Response, error)",
    },
    { name: "len", path: "/goroot/src/builtin/builtin.go", line: 155, kind: "func", signature: "func len(v Type) int" },
    // A stale saved copy of the current file: the editor text must win.
    { name: "helper", path: FETCH, line: 99, kind: "func", signature: "func helper()" },
  ],
};

test("package func and method with the same name stay apart (http.Get vs client.Get)", async () => {
  const { resolver } = setup(httpWorld);
  const pkgGet = locations(await resolver.definition({ path: FETCH, text: fetchSource, offset: at(fetchSource, "http.Get(url)", "Get") }));
  assert.deepEqual(pkgGet.map((location) => [location.line, location.kind]), [[450, "func"]]);
  assert.equal(pkgGet[0].external, true);
  assert.equal(pkgGet[0].detail, "net/http · client.go:450");
  const methodGet = locations(await resolver.definition({ path: FETCH, text: fetchSource, offset: at(fetchSource, "client.Get(url)", "Get") }));
  assert.deepEqual(methodGet.map((location) => [location.line, location.kind, location.owner]), [[470, "method", "Client"]]);
});

test("method on a value built from a composite literal (client := &http.Client{})", async () => {
  const { resolver, calls } = setup(httpWorld);
  const request = { path: FETCH, text: fetchSource, offset: at(fetchSource, "client.Do(nil)", "Do") };
  const result = await resolver.definition(request);
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.deepEqual(locations(result).map((location) => location.line), [590]);
  assert.ok(calls.length <= 3, calls.join("\n"));
  const hover = await resolver.hover(request);
  assert.equal(hover?.signature, "func (c *Client) Do(req *Request) (*Response, error)");
});

test("hover infers multi-value results and qualifies foreign types", async () => {
  const { resolver } = setup(httpWorld);
  const resp = await resolver.hover({ path: FETCH, text: fetchSource, offset: at(fetchSource, "= resp, err", "resp") });
  assert.equal(resp?.signature, "var resp *http.Response");
  const err = await resolver.hover({ path: FETCH, text: fetchSource, offset: at(fetchSource, "resp, err, r2", "err") });
  assert.equal(err?.signature, "var err error");
  const client = await resolver.hover({ path: FETCH, text: fetchSource, offset: at(fetchSource, "client.Do", "client") });
  assert.equal(client?.signature, "var client *http.Client");
});

test("composite literal keys resolve to struct fields", async () => {
  const { resolver } = setup(httpWorld);
  const request = { path: FETCH, text: fetchSource, offset: at(fetchSource, "{Timeout: 0}", "Timeout") };
  const [location] = locations(await resolver.definition(request));
  assert.deepEqual([location.path, location.line, location.kind], [HTTP + "/client.go", 106, "field"]);
});

test("import path opens the package entry; a bare package name jumps to its import", async () => {
  const { resolver } = setup(httpWorld);
  const pathClick = { path: FETCH, text: fetchSource, offset: at(fetchSource, '"net/http"', "http") };
  const [entry] = locations(await resolver.definition(pathClick));
  assert.deepEqual([entry.path, entry.line, entry.kind, entry.name], [HTTP + "/doc.go", 5, "package", "http"]);
  assert.equal(entry.doc, "Package http provides HTTP client and server implementations.");
  assert.equal(entry.external, true);
  const bare = { path: FETCH, text: fetchSource, offset: at(fetchSource, "http.Get(url)", "http") };
  const [spec] = locations(await resolver.definition(bare));
  assert.deepEqual([spec.path, spec.line, spec.kind], [FETCH, 3, "import"]);
  const hover = await resolver.hover(bare);
  assert.equal(hover?.signature, 'package http // import "net/http"');
  assert.equal(hover?.doc, "Package http provides HTTP client and server implementations.");
});

test("predeclared identifiers resolve into the builtin package", async () => {
  const { resolver } = setup(httpWorld);
  const request = { path: FETCH, text: fetchSource, offset: at(fetchSource, "return len(url)", "len") };
  const [location] = locations(await resolver.definition(request));
  assert.deepEqual([location.path, location.line, location.kind], ["/goroot/src/builtin/builtin.go", 155, "builtin"]);
  assert.equal(location.external, true);
  assert.equal((await resolver.hover(request))?.signature, "func len(v Type) int");
});

test("the editor text wins over the saved copy of the current file", async () => {
  const { resolver } = setup(httpWorld);
  const request = { path: FETCH, text: fetchSource, offset: at(fetchSource, "\thelper()", "helper") };
  const result = await resolver.definition(request);
  assert.deepEqual(locations(result).map((location) => [location.path, location.line]), [[FETCH, 16]]);
});

const API_MAIN = "/ws/cmd/tool/main.go";
const apiSource = [
  "package main",
  "",
  'import "example.com/app/api"',
  "",
  "func main() {",
  "\tc := api.NewClient()",
  "\tc.Send()",
  "}",
  "",
].join("\n");

const apiWorld: FakeWorld = {
  imports: { "example.com/app/api": { dir: "/ws/api" } },
  decls: [
    { name: "NewClient", path: "/ws/api/client.go", line: 12, kind: "func", typeExpr: "*Client", signature: "func NewClient() *Client" },
    { name: "Client", path: "/ws/api/client.go", line: 5, kind: "type", typeExpr: "struct" },
    { name: "Send", path: "/ws/api/client.go", line: 30, kind: "method", owner: "Client", signature: "func (c *Client) Send() error" },
  ],
};

test("constructor results type the variable (c := api.NewClient())", async () => {
  const { resolver } = setup(apiWorld);
  const result = await resolver.definition({ path: API_MAIN, text: apiSource, offset: at(apiSource, "c.Send()", "Send") });
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.deepEqual(locations(result).map((location) => [location.path, location.line]), [["/ws/api/client.go", 30]]);
});

const JOBS = "/ws/jobs/run.go";
const jobsSource = [
  "package jobs",
  "",
  'import "example.com/missing/pkg"',
  "",
  "func drain(list []*Item) {",
  "\tfor _, it := range list {",
  "\t\tit.Close()",
  "\t}",
  "\tx := mystery()",
  "\tx.Frobnicate()",
  "\tx.Reset()",
  "\tpkg.Thing() // Close here is a comment",
  "}",
  "",
].join("\n");

const jobsWorld: FakeWorld = {
  imports: {},
  decls: [
    { name: "Item", path: "/ws/jobs/item.go", line: 3, kind: "type", typeExpr: "struct" },
    { name: "Close", path: "/ws/jobs/item.go", line: 9, kind: "method", owner: "Item", signature: "func (i *Item) Close() error" },
    { name: "Reset", path: "/ws/jobs/pool.go", line: 20, kind: "method", owner: "Pool", signature: "func (p *Pool) Reset()" },
  ],
  search: (pattern) => {
    if (pattern.includes("Frobnicate")) {
      return [{ path: "/ws/other/thing.go", line: 42, column: 1, preview: "func (t *Thing) Frobnicate() error {", relPath: "other/thing.go" }];
    }
    if (pattern.includes("Thing")) {
      return [{ path: "/ws/vendored/pkg/thing.go", line: 7, column: 1, preview: "func Thing() {", relPath: "vendored/pkg/thing.go" }];
    }
    return [];
  },
};

test("range values take the element type of the operand", async () => {
  const { resolver } = setup(jobsWorld);
  const result = await resolver.definition({ path: JOBS, text: jobsSource, offset: at(jobsSource, "it.Close()", "Close") });
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.deepEqual(locations(result).map((location) => [location.path, location.line]), [["/ws/jobs/item.go", 9]]);
});

test("unknown types fall back to approximate name matches instead of none", async () => {
  const { resolver, calls } = setup(jobsWorld);
  const member = { path: JOBS, text: jobsSource, offset: at(jobsSource, "x.Frobnicate()", "Frobnicate") };
  const result = await resolver.definition(member);
  assert.equal(result.kind === "locations" && result.approximate, true);
  assert.deepEqual(locations(result).map((location) => [location.path, location.line, location.kind]), [
    ["/ws/other/thing.go", 42, "method"],
  ]);
  assert.equal(locations(result)[0].column, 17);
  // Same-name methods of the current package come before any workspace search.
  const reset = { path: JOBS, text: jobsSource, offset: at(jobsSource, "x.Reset()", "Reset") };
  const resetResult = await resolver.definition(reset);
  assert.equal(resetResult.kind === "locations" && resetResult.approximate, true);
  assert.deepEqual(locations(resetResult).map((location) => [location.path, location.line]), [["/ws/jobs/pool.go", 20]]);
  const resetHover = await resolver.hover(reset);
  assert.deepEqual([resetHover?.signature, resetHover?.approximate], ["func (p *Pool) Reset()", true]);
  // Hovers never scan the whole workspace: only an explicit click does.
  const searches = calls.filter((call) => call.startsWith("search ")).length;
  assert.equal(await resolver.hover({ ...member, offset: member.offset + 1 }), null);
  assert.equal(calls.filter((call) => call.startsWith("search ")).length, searches);
  // An import the native side cannot resolve still searches the workspace.
  const missing = await resolver.definition({ path: JOBS, text: jobsSource, offset: at(jobsSource, "pkg.Thing()", "Thing") });
  assert.deepEqual(locations(missing).map((location) => [location.path, location.kind]), [["/ws/vendored/pkg/thing.go", "func"]]);
  // Comments resolve to nothing.
  const comment = { path: JOBS, text: jobsSource, offset: at(jobsSource, "// Close here", "Close") };
  assert.deepEqual(await resolver.definition(comment), { kind: "none" });
  assert.equal(await resolver.hover(comment), null);
});

const SYS_MAIN = "/ws/cmd/x/main.go";
const sysSource = ["package main", "", 'import "example.com/app/sys"', "", "func main() { sys.Open() }", ""].join("\n");

test("build-constrained hits are dropped when matching ones exist; tests rank last", async () => {
  const { resolver } = setup({
    imports: { "example.com/app/sys": { dir: "/ws/sys" } },
    decls: [
      { name: "Open", path: "/ws/sys/open_helper_test.go", line: 3, kind: "func" },
      { name: "Open", path: "/ws/sys/open_windows.go", line: 10, kind: "func", platformMatch: false },
      { name: "Open", path: "/ws/sys/open_linux.go", line: 10, kind: "func", platformMatch: true },
    ],
  });
  const result = await resolver.definition({ path: SYS_MAIN, text: sysSource, offset: at(sysSource, "sys.Open", "Open") });
  assert.deepEqual(locations(result).map((location) => location.path), ["/ws/sys/open_linux.go", "/ws/sys/open_helper_test.go"]);
});

test("native lookups are cached with a TTL", async () => {
  let time = 0;
  const { resolver, calls } = setup(httpWorld, { now: () => time });
  const request = { path: FETCH, text: fetchSource, offset: at(fetchSource, "client.Do(nil)", "Do") };
  await resolver.definition(request);
  const first = calls.length;
  assert.ok(first > 0);
  await resolver.definition(request);
  await resolver.hover(request);
  assert.equal(calls.length, first, calls.join("\n"));
  time += 31_000;
  await resolver.definition(request);
  assert.equal(calls.length, first * 2, calls.join("\n"));
});

test("package clause names that differ from the import path are resolved natively", async () => {
  const source = ["package main", "", 'import "github.com/redis/go-redis/v9"', "", "func main() { _ = redis.NewClient(nil) }", ""].join("\n");
  const { resolver } = setup({
    imports: { "github.com/redis/go-redis/v9": { dir: REDIS, external: true, packageName: "redis" } },
    decls: [{ name: "NewClient", path: REDIS + "/redis.go", line: 700, kind: "func", typeExpr: "*Client" }],
  });
  const result = await resolver.definition({ path: MAIN, text: source, offset: at(source, "redis.NewClient", "NewClient") });
  assert.deepEqual(locations(result).map((location) => [location.path, location.line]), [[REDIS + "/redis.go", 700]]);
});

test("members promoted through an embedded type of another package", async () => {
  const source = [
    "package netx",
    "",
    'import "bufio"',
    "",
    "type Conn struct {",
    "\t*bufio.Reader",
    "\tid int",
    "}",
    "",
    "func use(c *Conn) {",
    "\t_, _ = c.ReadString('\\n')",
    "}",
    "",
  ].join("\n");
  const { resolver } = setup({
    imports: { bufio: { dir: "/goroot/src/bufio", external: true } },
    decls: [
      { name: "Reader", path: "/goroot/src/bufio/bufio.go", line: 32, kind: "type", typeExpr: "struct" },
      { name: "ReadString", path: "/goroot/src/bufio/bufio.go", line: 480, kind: "method", owner: "Reader" },
    ],
  });
  const result = await resolver.definition({ path: "/ws/netx/conn.go", text: source, offset: at(source, "c.ReadString", "ReadString") });
  assert.equal(result.kind === "locations" && result.approximate, false);
  assert.deepEqual(locations(result).map((location) => [location.path, location.line]), [["/goroot/src/bufio/bufio.go", 480]]);
});

test("struct literal keys name fields even when a local has the same name", async () => {
  const source = [
    "package web",
    "",
    "type Options struct {",
    "\t// name is shown in logs.",
    "\tname string",
    "}",
    "",
    "func build(name string) Options {",
    "\treturn Options{name: name}",
    "}",
    "",
  ].join("\n");
  const { resolver, calls } = setup({ imports: {}, decls: [] });
  const key = { path: FETCH, text: source, offset: at(source, "{name: name}", "name") };
  const [field] = locations(await resolver.definition(key));
  assert.deepEqual([field.path, field.line, field.kind, field.owner], [FETCH, 5, "field", "Options"]);
  const hover = await resolver.hover(key);
  assert.deepEqual([hover?.signature, hover?.doc], ["field name string", "name is shown in logs."]);
  // A field on its type's line does not inherit the type's doc comment.
  const oneLine = "package web\n\n// Server serves.\ntype Server struct{ addr string }\n\nfunc f(s Server) { _ = s.addr }\n";
  const addr = await resolver.hover({ path: FETCH, text: oneLine, offset: at(oneLine, "s.addr", "addr") });
  assert.deepEqual([addr?.signature, addr?.doc], ["field addr string", undefined]);
  const server = await resolver.hover({ path: FETCH, text: oneLine, offset: at(oneLine, "s Server", "Server") });
  assert.equal(server?.doc, "Server serves.");
  const value = { path: FETCH, text: source, offset: at(source, ": name}", "name") };
  const [param] = locations(await resolver.definition(value));
  assert.deepEqual([param.line, param.kind], [8, "param"]);
  assert.deepEqual(calls, []);
});
