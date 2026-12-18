import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkspaceSymbolRegex,
  currentSymbolRows,
  parseWorkspaceSymbolHit,
  type WorkspaceSymbolEntry,
} from "./workspaceSymbols";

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

  it("commits #symbol rows only for the query they were searched for", () => {
    const row = { name: "oldSymbol" } as WorkspaceSymbolEntry;
    const rows = { query: "foo", entries: [row] };
    // Same query (surrounding spaces ignored): the rows are committable.
    assert.deepEqual(currentSymbolRows(rows, "foo"), [row]);
    assert.deepEqual(currentSymbolRows(rows, " foo "), [row]);
    // The user typed #bar and pressed Enter while its scan is still running:
    // the #foo rows must not be opened.
    assert.deepEqual(currentSymbolRows(rows, "bar"), []);
    // A cleared query commits nothing either.
    assert.deepEqual(currentSymbolRows(rows, ""), []);
  });
});
