import { test } from "node:test";
import assert from "node:assert/strict";
import type { TsDefinition, TsHover, TsLocation } from "@/types";
import { createPrimer, createTsResolver, isTsPath, toCodeSymbols } from "./tsResolve";
import type { TsNavDeps } from "./tsResolve";

const location: TsLocation = {
  path: "/w/src/lib/ipc.ts",
  line: 12,
  column: 3,
  columnUtf16: 4,
  external: false,
  kind: "function",
  name: "load",
  signature: "function load(path: string): Promise<Config>",
  doc: "Loads it.",
  detail: "src/lib · ipc.ts:12",
};

function deps(def: TsDefinition | Error, hover: TsHover | null | Error = null): TsNavDeps & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    definition: async (...args) => {
      calls.push(args);
      if (def instanceof Error) throw def;
      return def;
    },
    hover: async () => {
      if (hover instanceof Error) throw hover;
      return hover;
    },
  };
}

test("isTsPath covers every TS/JS flavour", () => {
  for (const p of ["a.ts", "a.tsx", "a.js", "a.jsx", "a.mjs", "a.cjs", "a.mts", "a.cts", "a.d.ts", "A.TSX"]) {
    assert.equal(isTsPath(p), true, p);
  }
  for (const p of ["a.go", "a.py", "a.json", "ts", "a.tsv"]) assert.equal(isTsPath(p), false, p);
});

test("definition maps native locations with UTF-16 columns", async () => {
  const d = deps({ locations: [location], approximate: false });
  const resolver = createTsResolver(d);
  const result = await resolver.definition({ path: "/w/src/a.ts", text: "load()", offset: 1 });
  assert.deepEqual(d.calls, [["/w/src/a.ts", "load()", 1]]);
  assert.equal(result.kind, "locations");
  if (result.kind !== "locations") return;
  assert.equal(result.approximate, false);
  assert.deepEqual(result.locations[0], {
    path: "/w/src/lib/ipc.ts",
    line: 12,
    column: 4,
    external: false,
    kind: "function",
    name: "load",
    signature: "function load(path: string): Promise<Config>",
    doc: "Loads it.",
    detail: "src/lib · ipc.ts:12",
  });
});

test("definition degrades to none on empty answers and failures", async () => {
  const request = { path: "/w/a.ts", text: "", offset: 0 };
  assert.deepEqual(await createTsResolver(deps({ locations: [], approximate: false })).definition(request), { kind: "none" });
  assert.deepEqual(await createTsResolver(deps(new Error("missing command"))).definition(request), { kind: "none" });
});

test("approximate answers stay flagged", async () => {
  const result = await createTsResolver(deps({ locations: [location], approximate: true })).definition({ path: "/w/a.ts", text: "", offset: 0 });
  assert.equal(result.kind === "locations" && result.approximate, true);
});

test("hover returns signature, doc and the footer location", async () => {
  const hover: TsHover = { name: "load", kind: "function", signature: location.signature!, doc: "Loads it.", location, approximate: false };
  const resolver = createTsResolver(deps({ locations: [], approximate: false }, hover));
  const info = await resolver.hover!({ path: "/w/a.ts", text: "", offset: 0 });
  assert.equal(info?.signature, "function load(path: string): Promise<Config>");
  assert.equal(info?.doc, "Loads it.");
  assert.equal(info?.location?.column, 4);
  assert.equal(info?.approximate, undefined);
  assert.equal(await createTsResolver(deps({ locations: [], approximate: false }, new Error("x"))).hover!({ path: "/w/a.ts", text: "", offset: 0 }), null);
});

test("outline symbols become CodeSymbols with known kinds", () => {
  const symbols = toCodeSymbols([
    { name: "Viewer", kind: "class", line: 3, column: 14, columnUtf16: 14, depth: 0, detail: "extends Base" },
    { name: "render", kind: "method", line: 5, column: 3, columnUtf16: 3, depth: 1, detail: null },
    { name: "odd", kind: "getter", line: 9, column: 3, columnUtf16: 3, depth: 1 },
  ]);
  assert.deepEqual(symbols.map((s) => [s.name, s.kind, s.depth, s.detail]), [
    ["Viewer", "class", 0, "extends Base"],
    ["render", "method", 1, undefined],
    ["odd", "variable", 1, undefined],
  ]);
  assert.equal(new Set(symbols.map((s) => s.id)).size, 3);
});

test("primer warms each workspace root once and retries after a failure", async () => {
  const calls: string[] = [];
  let fail = true;
  const prime = createPrimer(async (root) => {
    calls.push(root);
    if (fail) throw new Error("not yet");
  });
  prime("/w");
  await new Promise((r) => setTimeout(r, 0));
  fail = false;
  prime("/w");
  prime("/w");
  prime("/other");
  prime("");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, ["/w", "/w", "/other"]);
});
