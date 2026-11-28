/**
 * What the quick-open field asks for, VS Code style:
 * - "name", "name:12", "name:12:5" — a file, optionally at a line and column;
 * - ":12", ":12:5" — a line (and column) in the current file;
 * - "@name" — a symbol (or Markdown heading) in the current file;
 * - "#name" — a symbol or Markdown heading across the workspace.
 */
export type QuickQuery =
  | { kind: "file"; query: string; line?: number; column?: number }
  | { kind: "line"; line?: number; column?: number }
  | { kind: "symbol"; query: string }
  | { kind: "workspaceSymbol"; query: string };

function positive(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const value = Number.parseInt(text, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parseQuickQuery(raw: string): QuickQuery {
  const text = raw.trim();
  if (text.startsWith("@")) return { kind: "symbol", query: text.slice(1).trim() };
  if (text.startsWith("#")) return { kind: "workspaceSymbol", query: text.slice(1).trim() };
  if (text.startsWith(":")) {
    const match = /^:\s*(\d+)?\s*(?:[:,]\s*(\d+))?\s*:?$/.exec(text);
    if (!match) return { kind: "line" };
    const line = positive(match[1]);
    if (!line) return { kind: "line" };
    const column = positive(match[2]);
    return column ? { kind: "line", line, column } : { kind: "line", line };
  }
  const match = /^(.*?)(?::(\d*))?(?::(\d*))?$/.exec(text);
  const query = (match?.[1] ?? text).trim();
  const line = positive(match?.[2]);
  if (!query) return { kind: "file", query: text };
  if (!line) return { kind: "file", query };
  const column = positive(match?.[3]);
  return column ? { kind: "file", query, line, column } : { kind: "file", query, line };
}

/** Case-insensitive subsequence test with a score that prefers word starts. */
export function symbolScore(query: string, name: string): number | null {
  if (!query) return 0;
  const needle = query.toLowerCase();
  const hay = name.toLowerCase();
  const exact = hay.indexOf(needle);
  if (exact === 0) return 300 - name.length;
  if (exact > 0) return 200 - exact - name.length * 0.1;
  let cursor = 0;
  let score = 100;
  for (const char of needle) {
    const found = hay.indexOf(char, cursor);
    if (found < 0) return null;
    score -= found - cursor;
    cursor = found + 1;
  }
  return score - name.length * 0.1;
}
