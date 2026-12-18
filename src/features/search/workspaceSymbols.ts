import type { SearchHit } from "@/types";
import { symbolScore } from "./quickOpenQuery";

export interface WorkspaceSymbolEntry {
  key: string;
  name: string;
  kindLabel: string;
  path: string;
  relPath: string;
  line: number;
  column: number;
  workspaceId: string;
  score: number;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rust-regex compatible pattern matching code declarations (TS/JS, Rust, Go,
 * Python, Java, C/C++) and Markdown headings containing `query`.
 */
export function buildWorkspaceSymbolRegex(query: string): string {
  const escaped = escapeRegexLiteral(query.trim());
  const codeDecl =
    "^\\s*(?:pub(?:\\([^)]*\\))?\\s+|export\\s+|default\\s+|public\\s+|private\\s+|protected\\s+|static\\s+|final\\s+|abstract\\s+|async\\s+)*(?:fn|function|func(?:\\s*\\([^)]*\\))?|class|interface|struct|enum|trait|type|record|def|const|let)\\s+([\\w$]*?" +
    escaped +
    "[\\w$]*)\\b";
  const mdHeading = "^(#{1,6})\\s+(.*" + escaped + ".*)$";
  return "(?:" + codeDecl + ")|(?:" + mdHeading + ")";
}

const CODE_EXTRACT =
  /^\s*(?:pub(?:\([^)]*\))?\s+|export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|final\s+|abstract\s+|async\s+)*(function|fn|func(?:\s*\([^)]*\))?|class|interface|struct|enum|trait|type|record|def|const|let)\s+([A-Za-z_$][\w$]*)/;

const MD_EXTRACT = /^(#{1,6})\s+(.+?)\s*$/;

export function parseWorkspaceSymbolHit(
  hit: SearchHit,
  query: string,
  workspaceId: string,
  rootPrefix = "",
): WorkspaceSymbolEntry | null {
  const lineText = hit.preview;
  const isMd = /\.(md|markdown|mdx)$/i.test(hit.relPath);
  if (isMd) {
    const md = MD_EXTRACT.exec(lineText);
    if (!md) return null;
    const hashes = md[1]!;
    const title = md[2]!.replace(/\s+#+\s*$/, "").trim();
    const score = symbolScore(query, title);
    if (score === null) return null;
    const relPath = rootPrefix + hit.relPath;
    return {
      key: hit.path + ":" + hit.line,
      name: title,
      kindLabel: "H" + hashes.length,
      path: hit.path,
      relPath,
      line: hit.line,
      column: 1,
      workspaceId,
      score: score - 5,
    };
  }
  const code = CODE_EXTRACT.exec(lineText);
  if (!code) return null;
  const rawKw = code[1]!;
  const name = code[2]!;
  const score = symbolScore(query, name);
  if (score === null) return null;
  const kw = rawKw === "function" ? "function" : rawKw.startsWith("func") ? "func" : rawKw;
  const relPath = rootPrefix + hit.relPath;
  return {
    key: hit.path + ":" + hit.line + ":" + name,
    name,
    kindLabel: kw,
    path: hit.path,
    relPath,
    line: hit.line,
    column: Math.max(1, lineText.indexOf(name) + 1),
    workspaceId,
    score,
  };
}

/** The rows a `#symbol` Enter may commit: only those searched for this query. */
export function currentSymbolRows(
  rows: { query: string; entries: WorkspaceSymbolEntry[] },
  query: string,
): WorkspaceSymbolEntry[] {
  return rows.query === query.trim() ? rows.entries : [];
}
