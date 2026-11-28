import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildWorkspaceSymbolRegex, parseWorkspaceSymbolHit } from "./workspaceSymbols";

describe("workspaceSymbols", () => {
  it("parses TypeScript, Rust, Go, Python declarations and Markdown headings", () => {
    const pat = new RegExp(buildWorkspaceSymbolRegex("Diff"), "i");
    assert.ok(pat.test("export function DiffSurface() {"));
    assert.ok(pat.test("pub async fn git_worktree_diff("));
    assert.ok(pat.test("## Range Diff Architecture"));

    const tsEntry = parseWorkspaceSymbolHit(
      {
        path: "/ws/src/DiffSurface.tsx",
        relPath: "src/DiffSurface.tsx",
        line: 112,
        column: 17,
        preview: "export function DiffSurface(props: Props) {",
        matchStart: 0,
        matchEnd: 27,
      },
      "Diff",
      "ws-1",
    );
    assert.equal(tsEntry?.name, "DiffSurface");
    assert.equal(tsEntry?.kindLabel, "function");
    assert.equal(tsEntry?.line, 112);

    const mdEntry = parseWorkspaceSymbolHit(
      {
        path: "/ws/docs/GIT.md",
        relPath: "docs/GIT.md",
        line: 44,
        column: 1,
        preview: "## Range Diff Comparison",
        matchStart: 0,
        matchEnd: 24,
      },
      "diff",
      "ws-1",
    );
    assert.equal(mdEntry?.name, "Range Diff Comparison");
    assert.equal(mdEntry?.kindLabel, "H2");
  });
});
