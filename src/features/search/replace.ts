import type { SearchHit } from "@/types";

/**
 * Pure replacement engine for workspace search & replace.
 *
 * Search (native and mock) reports one hit per matching line with a 1-based
 * character column. The panel replaces either that single match ("Replace") or
 * every occurrence on each matched line ("Replace All"). Both paths operate on
 * the original content in one pass, so a replacement that contains the query
 * (e.g. "a" -> "aa") can never be replaced twice.
 */

export interface ReplacePatternOptions {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
}

export interface LineReplaceResult {
  text: string;
  count: number;
}

export interface FileReplaceResult {
  content: string;
  replacements: number;
  /** "Replace" could not locate the exact hit (stale results / dialect drift). */
  missed: boolean;
}

/** Options shared by the two replacement modes. */
export interface FileReplaceOptions {
  /** Expand $1 / $& / $<name> only for regular expressions. */
  expand: boolean;
  /** When set, only this line/column match is replaced (Replace current). */
  target?: { line: number; column: number };
}

/** Regex metacharacters escaped for a literal query. */
function escapeLiteral(text: string): string {
  const special = "^$.*+?()[]{}|\\";
  let out = "";
  for (const char of text) out += special.includes(char) ? "\\" + char : char;
  return out;
}

/**
 * Builds the JavaScript matcher with the same flags the search panel uses.
 * Literal queries are escaped; whole-word wraps the body in word boundaries.
 * A Rust-only pattern (Unicode property escapes) may need the u flag, so the
 * regex path retries with it before reporting a failure.
 */
export function buildReplacePattern(options: ReplacePatternOptions): RegExp {
  const body = options.regex ? options.query : escapeLiteral(options.query);
  const source = options.wholeWord ? "\\b(?:" + body + ")\\b" : body;
  const flags = options.caseSensitive ? "g" : "gi";
  try {
    return new RegExp(source, flags);
  } catch (error) {
    if (options.regex) {
      try {
        return new RegExp(source, flags + "u");
      } catch {
        // Fall through to the original error: it names the offending pattern.
      }
    }
    throw error;
  }
}

/** 1-based character column (not UTF-16 units) of a match inside a line. */
export function matchColumn(line: string, match: { index?: number }): number {
  const index = Math.max(0, Math.min(line.length, match.index ?? 0));
  return Array.from(line.slice(0, index)).length + 1;
}

/**
 * Expands a replacement template for one match using JavaScript's replacement
 * token rules: $$, $&, the before/after tokens, $1..$99 and $<name>. Unknown
 * tokens stay literal, exactly like String.prototype.replace.
 */
export function expandReplacement(
  template: string,
  match: RegExpMatchArray,
  prefix: string,
  suffix: string,
): string {
  const groups = match.length - 1;
  let out = "";
  let index = 0;
  while (index < template.length) {
    const char = template[index];
    if (char !== "$") {
      out += char;
      index += 1;
      continue;
    }
    const next = template[index + 1];
    if (next === undefined) {
      out += "$";
      index += 1;
      continue;
    }
    if (next === "$") {
      out += "$";
      index += 2;
      continue;
    }
    if (next === "&") {
      out += match[0];
      index += 2;
      continue;
    }
    if (next === "\u0060") {
      out += prefix;
      index += 2;
      continue;
    }
    if (next === "'") {
      out += suffix;
      index += 2;
      continue;
    }
    if (next === "<") {
      const end = template.indexOf(">", index + 2);
      if (end < 0) {
        out += "$";
        index += 1;
        continue;
      }
      const name = template.slice(index + 2, end);
      const value = match.groups?.[name];
      if (value !== undefined) {
        out += value;
        index = end + 1;
      } else {
        out += "$";
        index += 1;
      }
      continue;
    }
    if (/[0-9]/.test(next)) {
      const second = template[index + 2];
      const twoDigit = second !== undefined && /[0-9]/.test(second);
      const twoValue = twoDigit ? Number.parseInt(next + second, 10) : -1;
      if (twoDigit && twoValue > 0 && twoValue <= groups) {
        out += match[twoValue] ?? "";
        index += 3;
        continue;
      }
      const oneValue = Number.parseInt(next, 10);
      if (oneValue > 0 && oneValue <= groups) {
        out += match[oneValue] ?? "";
        index += 2;
        continue;
      }
      out += "$";
      index += 1;
      continue;
    }
    out += "$";
    index += 1;
  }
  return out;
}

/** Replaces every match on one line. */
export function replaceAllOnLine(
  line: string,
  pattern: RegExp,
  replacement: string,
  expand: boolean,
): LineReplaceResult | null {
  const matches = Array.from(line.matchAll(pattern));
  if (matches.length === 0) return null;
  let out = "";
  let cursor = 0;
  let count = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    out += line.slice(cursor, index);
    out += expand
      ? expandReplacement(replacement, match, line.slice(0, index), line.slice(index + match[0].length))
      : replacement;
    cursor = index + match[0].length;
    count += 1;
  }
  out += line.slice(cursor);
  return { text: out, count };
}

/** Replaces exactly one match identified by its 1-based character column. */
export function replaceAtOnLine(
  line: string,
  pattern: RegExp,
  replacement: string,
  column: number,
  expand: boolean,
): LineReplaceResult | null {
  const matches = Array.from(line.matchAll(pattern));
  const target = matches.find((match) => matchColumn(line, match) === column);
  if (!target) return null;
  const index = target.index ?? 0;
  const prefix = line.slice(0, index);
  const suffix = line.slice(index + target[0].length);
  const expanded = expand ? expandReplacement(replacement, target, prefix, suffix) : replacement;
  return { text: prefix + expanded + suffix, count: 1 };
}

/**
 * Applies replacements to a whole file, preserving CRLF line endings and any
 * trailing newline. Replace All touches only the lines that produced a result
 * (the search cap is the safety boundary); Replace touches one exact
 * line/column match.
 */
export function applyFileReplacements(
  content: string,
  lines: number[],
  pattern: RegExp,
  replacement: string,
  options: FileReplaceOptions,
): FileReplaceResult {
  const split = content.split("\n");
  if (options.target) {
    const index = options.target.line - 1;
    if (index < 0 || index >= split.length) {
      return { content, replacements: 0, missed: true };
    }
    const raw = split[index];
    const carriage = raw.endsWith("\r");
    const body = carriage ? raw.slice(0, -1) : raw;
    const result = replaceAtOnLine(body, pattern, replacement, options.target.column, options.expand);
    if (!result) return { content, replacements: 0, missed: true };
    split[index] = result.text + (carriage ? "\r" : "");
    return { content: split.join("\n"), replacements: result.count, missed: false };
  }

  let replacements = 0;
  for (const lineNumber of Array.from(new Set(lines)).sort((a, b) => a - b)) {
    const index = lineNumber - 1;
    if (index < 0 || index >= split.length) continue;
    const raw = split[index];
    const carriage = raw.endsWith("\r");
    const body = carriage ? raw.slice(0, -1) : raw;
    const result = replaceAllOnLine(body, pattern, replacement, options.expand);
    if (!result) continue;
    split[index] = result.text + (carriage ? "\r" : "");
    replacements += result.count;
  }
  return { content: split.join("\n"), replacements, missed: false };
}

/** Groups hits by absolute file path and dedupes the matched line numbers. */
export function groupHitsByFile(hits: SearchHit[]): { path: string; lines: number[] }[] {
  const map = new Map<string, Set<number>>();
  for (const hit of hits) {
    const bucket = map.get(hit.path);
    if (bucket) bucket.add(hit.line);
    else map.set(hit.path, new Set([hit.line]));
  }
  return Array.from(map, ([path, lines]) => ({
    path,
    lines: Array.from(lines).sort((a, b) => a - b),
  })).sort((a, b) => a.path.localeCompare(b.path));
}

/** Human-readable error text shared by the panel and the hook. */
export function replaceErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
