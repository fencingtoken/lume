import { test } from "node:test";
import assert from "node:assert/strict";
import type { JavaDefinition, JavaHover, JavaLocation } from "@/types";
import { createJavaResolver, isJavaPath } from "./javaProvider";

const location: JavaLocation = {
  path: "/w/src/main/java/a/Box.java",
  line: 3,
  column: 14,
  columnUtf16: 14,
  external: false,
  kind: "class",
  name: "Box",
  signature: "public class Box",
  doc: "A box.",
  detail: "src/main/java/a · Box.java:3",
};

const request = { path: "/w/src/main/java/b/Use.java", text: "", offset: 0 };

test("java: .java paths only", () => {
  assert.ok(isJavaPath("/w/A.java"));
  assert.ok(isJavaPath("/w/A.JAVA"));
  assert.ok(!isJavaPath("/w/A.javascript"));
  assert.ok(!isJavaPath("/w/A.kt"));
});

test("java: locations map to the editor's UTF-16 columns", async () => {
  const resolver = createJavaResolver({
    definition: async () => ({ locations: [{ ...location, column: 2, columnUtf16: 3 }], approximate: false }),
    hover: async () => null,
  });
  const result = await resolver.definition(request);
  assert.equal(result.kind, "locations");
  if (result.kind !== "locations") return;
  assert.equal(result.locations[0].column, 3);
  assert.equal(result.locations[0].signature, "public class Box");
});

test("java: an empty or failed answer hands the click to the generic search", async () => {
  const empty = createJavaResolver({
    definition: async () => ({ locations: [], approximate: false }),
    hover: async () => null,
  });
  assert.deepEqual(await empty.definition(request), { kind: "generic" });
  const failing = createJavaResolver({
    definition: () => Promise.reject(new Error("missing command")),
    hover: () => Promise.reject(new Error("missing command")),
  });
  assert.deepEqual(await failing.definition(request), { kind: "generic" });
  assert.equal(await failing.hover?.(request), null);
});

test("java: only the newest definition and hover request answer", async () => {
  const pending: Array<(value: JavaDefinition) => void> = [];
  const hovers: Array<(value: JavaHover | null) => void> = [];
  const resolver = createJavaResolver({
    definition: () => new Promise((resolve) => pending.push(resolve)),
    hover: () => new Promise((resolve) => hovers.push(resolve)),
  });
  const first = resolver.definition(request);
  const second = resolver.definition(request);
  pending[1]({ locations: [location], approximate: false });
  pending[0]({ locations: [location], approximate: false });
  assert.deepEqual(await first, { kind: "none" });
  assert.equal((await second).kind, "locations");
  const hover: JavaHover = { name: "Box", kind: "class", signature: "public class Box", doc: "A box.", location, approximate: false };
  const h1 = resolver.hover!(request);
  const h2 = resolver.hover!(request);
  hovers[0](hover);
  hovers[1](hover);
  assert.equal(await h1, null);
  const card = await h2;
  assert.equal(card?.signature, "public class Box");
  assert.equal(card?.doc, "A box.");
  assert.equal(card?.location?.path, location.path);
  assert.equal(card?.approximate, undefined);
});
