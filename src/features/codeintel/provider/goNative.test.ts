import { test } from "node:test";
import assert from "node:assert/strict";
import type { GoHover, GoLocation } from "@/types";
import { createGoNativeProvider, goLocationDetail, type GoNativeDeps } from "./goNative";

const at = (line: number, column: number, offset: number) => ({
  line,
  column,
  columnUtf16: column,
  offsetUtf16: offset,
});

const loc = (path: string, name: string, kind = "func", external = false): GoLocation => ({
  path,
  external,
  start: at(9, 5, 120),
  end: at(9, 5 + name.length, 120 + name.length),
  preview: "func " + name + "() {",
  name,
  kind,
});

const request = { path: "/ws/main.go", text: "package main", offset: 3 };

function deps(overrides: Partial<GoNativeDeps>): GoNativeDeps {
  return {
    definition: async () => [],
    hover: async () => null,
    implementations: async () => [],
    references: async () => [],
    workspaceRoots: ["/ws"],
    ...overrides,
  };
}

test("native definitions map to 1-based exact locations", async () => {
  const provider = createGoNativeProvider(deps({ definition: async () => [loc("/ws/pkg/x.go", "Run")] }));
  const result = await provider.definition(request);
  assert.equal(result.kind, "locations");
  if (result.kind !== "locations") return;
  assert.equal(result.approximate, false);
  assert.deepEqual(result.locations[0], {
    path: "/ws/pkg/x.go",
    line: 10,
    column: 6,
    external: false,
    kind: "func",
    name: "Run",
    signature: "func Run() {",
    detail: "pkg/x.go:10",
  });
});

test("an empty or failed native answer hands definition to the generic search; hover shows nothing", async () => {
  const empty = createGoNativeProvider(deps({}));
  assert.deepEqual(await empty.definition(request), { kind: "generic" });
  assert.equal(await empty.hover?.(request), null);
  const failing = createGoNativeProvider(
    deps({ definition: () => Promise.reject(new Error("unknown command")), hover: () => Promise.reject(new Error("x")) }),
  );
  assert.deepEqual(await failing.definition(request), { kind: "generic" });
  assert.equal(await failing.hover?.(request), null);
});

/** A promise settled from outside, to order native answers. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

test("a superseded answer never starts the generic search or shows a card", async () => {
  const first = deferred<GoLocation[]>();
  const firstHover = deferred<GoHover | null>();
  let definitionCalls = 0;
  let hoverCalls = 0;
  const hover: GoHover = {
    signature: "func Run()",
    typeString: "func()",
    doc: "",
    start: null,
    end: null,
    definition: loc("/ws/x.go", "Run"),
  };
  const provider = createGoNativeProvider(
    deps({
      definition: () => (definitionCalls++ === 0 ? first.promise : Promise.resolve([loc("/ws/x.go", "Run")])),
      hover: () => (hoverCalls++ === 0 ? firstHover.promise : Promise.resolve(null)),
    }),
  );
  const older = provider.definition(request);
  const newer = await provider.definition(request);
  assert.equal(newer.kind === "locations" && newer.approximate, false);
  // The native side answers the superseded request with [].
  first.resolve([]);
  assert.deepEqual(await older, { kind: "none" });
  // An older hover answer that arrives late is dropped too.
  const olderHover = provider.hover!(request);
  const newerHover = provider.hover!(request);
  firstHover.resolve(hover);
  assert.equal(await olderHover, null);
  assert.equal(await newerHover, null);
});

test("hover keeps the native signature and is never approximate", async () => {
  const provider = createGoNativeProvider(
    deps({
      hover: async () => ({
        signature: "func Run(ctx context.Context) error",
        typeString: "func(ctx context.Context) error",
        doc: "Run runs.",
        start: null,
        end: null,
        definition: loc("/ws/x.go", "Run"),
      }),
    }),
  );
  const info = await provider.hover?.(request);
  assert.equal(info?.signature, "func Run(ctx context.Context) error");
  assert.equal(info?.doc, "Run runs.");
  assert.equal(info?.approximate, false);
  assert.equal(info?.location?.line, 10);
});

test("implementations mark interfaces and references keep offsets", async () => {
  const provider = createGoNativeProvider(
    deps({
      implementations: async () => [{ ...loc("/ws/r.go", "Reader", "type"), isInterface: true }],
      references: async () => [{ ...loc("/ws/r.go", "Read", "method"), isDefinition: true, via: null, viaName: null }],
    }),
  );
  const impls = await provider.implementations?.(request);
  assert.equal(impls?.[0].kind, "interface");
  const refs = await provider.references?.(request);
  assert.deepEqual([refs?.[0].from, refs?.[0].to, refs?.[0].isDefinition], [120, 124, true]);
  assert.equal(refs?.[0].via, undefined);
});

test("references keep the via partner label and drop null", async () => {
  const through = {
    ...loc("/ws/r.go", "Read", "method"),
    isDefinition: false,
    via: "interface" as const,
    viaName: "io.Reader",
  };
  const direct = { ...loc("/ws/r.go", "Read", "method"), isDefinition: false, via: null, viaName: null };
  const provider = createGoNativeProvider(deps({ references: async () => [through, direct] }));
  const refs = await provider.references?.(request);
  assert.deepEqual(refs?.map((item) => [item.via, item.viaName]), [["interface", "io.Reader"], [undefined, undefined]]);
});

test("details name the package for files outside the workspace", () => {
  assert.equal(goLocationDetail("/usr/local/go/src/net/http/client.go", 590, ["/ws"]), "net/http · client.go:590");
  assert.equal(
    goLocationDetail("/Users/a/go/pkg/mod/github.com/x/y@v1.2.0/z/z.go", 3, ["/ws"]),
    "github.com/x/y@v1.2.0/z · z.go:3",
  );
  assert.equal(goLocationDetail("/ws/inner/a.go", 4, ["/ws", "/ws/inner"]), "a.go:4");
});
