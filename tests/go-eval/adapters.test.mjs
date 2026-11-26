// Pins the native adapter's request and response mapping so a correct native
// answer can never be scored as a miss. Part of pnpm run test:unit; alone:
// node --test tests/go-eval/adapters.test.mjs
// (no go, gopls or CLI binary needed; the CLI is faked).
import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeAdapter, normalizeLocation } from "../../scripts/dev/go-eval/adapters.mjs";
import { scoreDefinition, scoreHover, scoreSet } from "../../scripts/dev/go-eval/score.mjs";

const root = "/w";
// "é" before the target makes byte, code point and UTF-16 columns differ.
const req = { path: "/w/a.go", text: "", offset: 120, byteOffset: 122, line: 9, col: 14, workspaceRoot: root };
const truth = [{ path: "/w/b.go", line: 5, col: 7, endCol: 10 }];

function fakeCli(answers) {
  const calls = [];
  return {
    calls,
    async call(cmd, args) {
      if (cmd === "commands") return Object.keys(answers);
      calls.push({ cmd, args });
      return answers[cmd];
    },
  };
}

test("raw GoLocation (0-based start, UTF-16 column) maps to the truth convention", () => {
  assert.deepEqual(normalizeLocation({ path: "/w/b.go", start: { line: 4, column: 5, columnUtf16: 6 } }), {
    path: "/w/b.go", line: 5, column: 7,
  });
  assert.deepEqual(normalizeLocation({ path: "/w/b.go", line: 5, column: 7 }), { path: "/w/b.go", line: 5, column: 7 });
});

test("native definition: UTF-16 offset sent, raw and harness shapes both score exact", async () => {
  for (const loc of [
    { path: "/w/b.go", start: { line: 4, column: 5, columnUtf16: 6 }, external: false, kind: "func" },
    { path: "/w/b.go", line: 5, column: 7, external: false, kind: "func" },
  ]) {
    const cli = fakeCli({ go_definition: { locations: [loc], approximate: false } });
    const session = await nativeAdapter("definition=go_definition").open({ cli, root });
    const result = await session.definition(req);
    const sent = cli.calls[0].args;
    assert.equal(sent.offsetUtf16, 120);
    assert.equal(sent.utf16Offset, 120);
    assert.equal("offset" in sent, false, "byte offsets must not be sent");
    assert.deepEqual(scoreDefinition(result, truth), { outcome: "exact", column: true });
  }
});

test("native implementations, references and hover map to scored hits", async () => {
  const cli = fakeCli({
    go_implementations: { locations: [{ path: "/w/b.go", start: { line: 4, column: 6, columnUtf16: 6 } }] },
    go_references: [{ path: "/w/b.go", line: 5, column: 7 }],
    go_hover: { signature: "func F(a, b int) error", typeString: "func(a int, b int) error", doc: "" },
  });
  const session = await nativeAdapter(
    "implementation=go_implementations,references=go_references,hover=go_hover",
  ).open({ cli, root });
  assert.equal(scoreSet(await session.implementation(req), truth, req).outcome, "exact");
  assert.equal(scoreSet(await session.references(req), truth, req).outcome, "exact");
  assert.equal(scoreHover(await session.hover(req), "func pkg.F(a int, b int) error").outcome, "exact");
});

test("commands missing from the CLI are unsupported, not misses", async () => {
  const session = await nativeAdapter("definition=go_definition").open({ cli: fakeCli({}), root });
  assert.equal(session.definition, undefined);
});
