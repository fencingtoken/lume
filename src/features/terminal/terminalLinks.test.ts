import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractTerminalFileLinks,
  isPathInsideRoots,
  resolveTerminalPath,
} from "./terminalLinks";

describe("terminalLinks", () => {
  it("parses Rust, TypeScript, Go, and Python stack trace locations", () => {
    const rust = extractTerminalFileLinks("  --> src-tauri/src/git/diff.rs:142:9");
    assert.equal(rust.length, 1);
    assert.equal(rust[0]?.rawPath, "src-tauri/src/git/diff.rs");
    assert.equal(rust[0]?.line, 142);
    assert.equal(rust[0]?.column, 9);

    const ts = extractTerminalFileLinks("src/features/git/DiffViewer.tsx(88,15): error TS2322");
    assert.equal(ts.length, 1);
    assert.equal(ts[0]?.rawPath, "src/features/git/DiffViewer.tsx");
    assert.equal(ts[0]?.line, 88);
    assert.equal(ts[0]?.column, 15);

    const py = extractTerminalFileLinks('  File "app/server/main.py", line 204, in handle');
    assert.equal(py.length, 1);
    assert.equal(py[0]?.rawPath, "app/server/main.py");
    assert.equal(py[0]?.line, 204);
  });

  it("ignores http/https URLs", () => {
    const web = extractTerminalFileLinks("visit https://example.com/docs/guide.md:80 now");
    assert.equal(web.length, 0);
  });

  it("resolves relative paths against cwd and checks workspace roots", () => {
    const abs = resolveTerminalPath("./src/../src/lib/path.ts", "/Users/demo/atlas");
    assert.equal(abs, "/Users/demo/atlas/src/lib/path.ts");
    assert.equal(isPathInsideRoots(abs!, ["/Users/demo/atlas"]), true);
    assert.equal(isPathInsideRoots("/etc/passwd", ["/Users/demo/atlas"]), false);
  });
});
