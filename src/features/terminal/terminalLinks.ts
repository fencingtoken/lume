/**
 * File path + line/column link detection for terminal output (compiler errors,
 * stack traces, test failures, grep / git output).
 */

export interface ParsedTerminalLink {
  /** 0-based start index in the line string. */
  start: number;
  /** 0-based exclusive end index in the line string. */
  end: number;
  text: string;
  rawPath: string;
  line?: number;
  column?: number;
}

const PYTHON_TRACE = /File\s+"([^"\n]+?\.[A-Za-z0-9]{1,10})",\s+line\s+(\d+)/g;

// Matches paths like src/foo/bar.ts:42:9, ./main.go:18, /Users/a/b.rs(12,4), Cargo --> src/lib.rs:10:5
const FILE_TOKEN =
  /(?:^|[\s("'`\[<])((?:\.{1,2}\/|\/|~\/)?(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}|[A-Za-z0-9._-]+\.(?:rs|go|ts|tsx|js|jsx|mjs|cjs|py|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|md|json|toml|ya?ml|css|html|sql|vue|svelte))(?:(?::(\d+)(?::(\d+))?)|(?:\((\d+)(?:,\s*(\d+))?\)))?(?=$|[\s)"'`\]>,;:])/g;

function positiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function isUrlPrefix(line: string, start: number): boolean {
  const before = line.slice(Math.max(0, start - 8), start).toLowerCase();
  return before.endsWith("http:") || before.endsWith("https:") || before.endsWith("file:") || before.endsWith("ws:");
}

export function extractTerminalFileLinks(line: string): ParsedTerminalLink[] {
  if (!line || line.length > 2000) return [];
  const out: ParsedTerminalLink[] = [];

  PYTHON_TRACE.lastIndex = 0;
  let pyMatch: RegExpExecArray | null;
  while ((pyMatch = PYTHON_TRACE.exec(line)) !== null) {
    const start = pyMatch.index;
    const end = start + pyMatch[0].length;
    out.push({
      start,
      end,
      text: pyMatch[0],
      rawPath: pyMatch[1]!,
      line: positiveInt(pyMatch[2]),
    });
  }

  FILE_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_TOKEN.exec(line)) !== null) {
    const full = match[0];
    const pathPart = match[1]!;
    const offsetInFull = full.indexOf(pathPart);
    const start = match.index + offsetInFull;
    const end = match.index + full.length;
    if (isUrlPrefix(line, start)) continue;
    // Skip overlaps with Python trace matches.
    if (out.some((existing) => start < existing.end && end > existing.start)) continue;
    const lineNum = positiveInt(match[2] ?? match[4]);
    const colNum = positiveInt(match[3] ?? match[5]);
    out.push({
      start,
      end,
      text: line.slice(start, end),
      rawPath: pathPart,
      line: lineNum,
      column: colNum,
    });
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

/** Map a UTF-16 string offset to a 1-based terminal cell column. */
export function stringIndexToCellColumn(
  bufferLine: { length: number; getCell: (x: number) => { getChars(): string; getWidth(): number } | undefined },
  targetIndex: number,
): number {
  let strCursor = 0;
  for (let col = 0; col < bufferLine.length; col += 1) {
    if (strCursor >= targetIndex) return col + 1;
    const cell = bufferLine.getCell(col);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) continue;
    const chars = cell.getChars();
    strCursor += chars.length || 1;
  }
  // The loop ran through every cell: targetIndex is the end of the row's
  // text (or beyond it). The cell column after the row is cells + 1 — using
  // the string length here undercounts rows that contain wide characters.
  return bufferLine.length + 1;
}

/** Normalize `rawPath` against `cwd` into a clean POSIX absolute path. */
export function resolveTerminalPath(rawPath: string, cwd: string, homeDir = "/Users"): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let joined = trimmed;
  if (trimmed.startsWith("~/")) {
    const homeMatch = /^(\/Users\/[^/]+|\/home\/[^/]+)/.exec(cwd);
    const baseHome = homeMatch ? homeMatch[1]! : homeDir;
    joined = baseHome + trimmed.slice(1);
  } else if (!trimmed.startsWith("/")) {
    if (!cwd) return null;
    joined = cwd.replace(/\/+$/, "") + "/" + trimmed;
  }
  const parts: string[] = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return "/" + parts.join("/");
}

export function isPathInsideRoots(candidate: string, roots: readonly string[]): boolean {
  const clean = candidate.replace(/\/+$/, "");
  return roots.some((root) => {
    const r = root.replace(/\/+$/, "");
    return clean === r || clean.startsWith(r + "/");
  });
}
