import type { JsonFlavor } from "./jsonFlavor";

export type { JsonFlavor };

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface JsonParseError {
  /** Human-readable parser message (English; the UI supplies the locale around it). */
  message: string;
  /** 1-based line in the original document. */
  line: number;
  /** 1-based column (UTF-16 code units) in the original document. */
  column: number;
  /** 0-based character offset in the original document. */
  offset: number;
}

export type JsonParseResult =
  | { ok: true; value: JsonValue }
  | { ok: false; error: JsonParseError };

export type JsonValidation =
  | { status: "unknown"; text: string }
  | { status: "valid"; text: string; value: JsonValue }
  | { status: "invalid"; text: string; error: JsonParseError };

export type JsonTransformResult =
  | { ok: true; text: string }
  | { ok: false; error: JsonParseError };

export interface LineColumn {
  line: number;
  column: number;
}

/** Resolves an offset to a 1-based line/column pair. */
export function offsetToLineColumn(text: string, offset: number): LineColumn {
  const clamped = Math.min(Math.max(0, offset), text.length);
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < clamped; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
}

export function offsetForLineColumn(text: string, line: number, column: number): number {
  const targetLine = Math.max(1, line);
  const targetColumn = Math.max(1, column);
  let currentLine = 1;
  let index = 0;
  while (currentLine < targetLine && index < text.length) {
    if (text.charCodeAt(index) === 10) currentLine += 1;
    index += 1;
  }
  return Math.min(text.length, index + targetColumn - 1);
}

const JSON_WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

/**
 * Masks a JSONC document into strict JSON while preserving every offset and
 * newline. Line/block comments and trailing commas become spaces, so parser
 * positions still map 1:1 onto the document the user sees.
 */
export function maskJsoncForParsing(text: string): string {
  const chars = text.split("");
  let index = 0;
  let inString = false;
  while (index < chars.length) {
    const char = text[index];
    if (inString) {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      index += 1;
      continue;
    }
    if (char === "/" && text[index + 1] === "/") {
      while (index < chars.length && text[index] !== "\n") {
        chars[index] = " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      chars[index] = " ";
      chars[index + 1] = " ";
      index += 2;
      while (index < chars.length && !(text[index] === "*" && text[index + 1] === "/")) {
        if (text[index] !== "\n" && text[index] !== "\r") chars[index] = " ";
        index += 1;
      }
      if (index < chars.length) {
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 2;
      }
      continue;
    }
    index += 1;
  }

  // Second pass: trailing commas (outside strings) become spaces. The comment
  // masking above already turned comments into whitespace, so a simple
  // look-ahead is enough here as long as strings are skipped.
  const masked = chars.join("");
  const result = masked.split("");
  inString = false;
  for (let cursor = 0; cursor < masked.length; cursor += 1) {
    const char = masked[cursor];
    if (inString) {
      if (char === "\\") {
        cursor += 1;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char !== ",") continue;
    let lookahead = cursor + 1;
    while (lookahead < masked.length && JSON_WHITESPACE.has(masked[lookahead])) {
      lookahead += 1;
    }
    if (masked[lookahead] === "}" || masked[lookahead] === "]") result[cursor] = " ";
  }
  return result.join("");
}

/**
 * Hand-written JSON scanner used only to recover an error offset when JSON.parse
 * omits the "position" field (e.g. trailing commas in V8).
 */
function scanJsonErrorOffset(text: string): number {
  let index = 0;
  const fail = (at: number = index): never => {
    throw { at };
  };
  const skipWhitespace = () => {
    while (index < text.length && JSON_WHITESPACE.has(text[index])) index += 1;
  };
  const scanString = () => {
    index += 1;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        index += 1;
        return;
      }
      if (char === "\\") {
        index += 1;
        if (index >= text.length) fail();
        const escape = text[index];
        if (escape === "u") {
          for (let digit = 1; digit <= 4; digit += 1) {
            const hex = text[index + digit];
            if (!hex || !/[0-9a-fA-F]/.test(hex)) fail(index + digit);
          }
          index += 5;
        } else if ('"\\/bfnrt'.includes(escape)) {
          index += 1;
        } else {
          fail(index);
        }
        continue;
      }
      if (char.charCodeAt(0) < 0x20) fail();
      index += 1;
    }
    fail(text.length);
  };
  const scanLiteral = (word: string) => {
    if (text.slice(index, index + word.length) !== word) fail();
    index += word.length;
  };
  const scanNumber = () => {
    if (text[index] === "-") index += 1;
    if (text[index] === "0") {
      index += 1;
    } else if (/[1-9]/.test(text[index] ?? "")) {
      while (/[0-9]/.test(text[index] ?? "")) index += 1;
    } else {
      fail();
    }
    if (text[index] === ".") {
      index += 1;
      if (!/[0-9]/.test(text[index] ?? "")) fail();
      while (/[0-9]/.test(text[index] ?? "")) index += 1;
    }
    if (text[index] === "e" || text[index] === "E") {
      index += 1;
      if (text[index] === "+" || text[index] === "-") index += 1;
      if (!/[0-9]/.test(text[index] ?? "")) fail();
      while (/[0-9]/.test(text[index] ?? "")) index += 1;
    }
  };
  const scanValue = (): void => {
    skipWhitespace();
    const char = text[index];
    if (char === "{") {
      index += 1;
      skipWhitespace();
      if (text[index] === "}") {
        index += 1;
        return;
      }
      for (;;) {
        skipWhitespace();
        if (text[index] !== '"') fail();
        scanString();
        skipWhitespace();
        if (text[index] !== ":") fail();
        index += 1;
        scanValue();
        skipWhitespace();
        if (text[index] === ",") {
          index += 1;
          continue;
        }
        if (text[index] === "}") {
          index += 1;
          return;
        }
        fail();
      }
    }
    if (char === "[") {
      index += 1;
      skipWhitespace();
      if (text[index] === "]") {
        index += 1;
        return;
      }
      for (;;) {
        scanValue();
        skipWhitespace();
        if (text[index] === ",") {
          index += 1;
          continue;
        }
        if (text[index] === "]") {
          index += 1;
          return;
        }
        fail();
      }
    }
    if (char === '"') {
      scanString();
      return;
    }
    if (char === "t") {
      scanLiteral("true");
      return;
    }
    if (char === "f") {
      scanLiteral("false");
      return;
    }
    if (char === "n") {
      scanLiteral("null");
      return;
    }
    if (char === "-" || /[0-9]/.test(char ?? "")) {
      scanNumber();
      return;
    }
    fail();
  };

  try {
    scanValue();
    skipWhitespace();
    if (index < text.length) fail();
    return -1;
  } catch (reason) {
    if (reason && typeof reason === "object" && "at" in reason) {
      return Number((reason as { at: number }).at);
    }
    return 0;
  }
}

function cleanJsonMessage(raw: string): string {
  let message = raw.split("\n")[0].trim();
  // V8 appends a quoted document excerpt (sometimes multi-line) to some errors.
  message = message.replace(/,?\s*\.\.\..*$/, "");
  message = message.replace(/,\s*"[\s\S]*$/, "");
  message = message.replace(/\s+in JSON at position \d+(?:\s*\(line \d+ column \d+\))?/i, "");
  return message.trim().replace(/"$/, "") || "Invalid JSON";
}

export function parseJsonText(text: string, flavor: JsonFlavor): JsonParseResult {
  const source = flavor === "jsonc" ? maskJsoncForParsing(text) : text;
  try {
    const value = JSON.parse(source) as JsonValue;
    return { ok: true, value };
  } catch (reason) {
    const raw = reason instanceof Error ? reason.message : String(reason);
    const position = /position\s+(\d+)/i.exec(raw);
    const lineColumn = /line\s+(\d+)\s+column\s+(\d+)/i.exec(raw);
    let offset: number;
    if (position) {
      offset = Number.parseInt(position[1], 10);
    } else if (lineColumn) {
      offset = offsetForLineColumn(text, Number.parseInt(lineColumn[1], 10), Number.parseInt(lineColumn[2], 10));
    } else {
      const scanned = scanJsonErrorOffset(source);
      offset = scanned >= 0 ? scanned : 0;
    }
    offset = Math.min(Math.max(0, offset), text.length);
    const { line, column } = offsetToLineColumn(text, offset);
    return { ok: false, error: { message: cleanJsonMessage(raw), line, column, offset } };
  }
}

function hasTrailingNewline(text: string): boolean {
  return /\r?\n$/.test(text);
}

function documentEol(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** Pretty-prints with a 2-space indent, preserving the document EOL and trailing newline. */
export function formatJsonText(text: string, flavor: JsonFlavor): JsonTransformResult {
  const parsed = parseJsonText(text, flavor);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const eol = documentEol(text);
  let output = JSON.stringify(parsed.value, null, 2);
  if (eol !== "\n") output = output.replace(/\n/g, eol);
  if (hasTrailingNewline(text)) output += eol;
  return { ok: true, text: output };
}

/** Compacts a document to a single line, preserving the document trailing newline. */
export function minifyJsonText(text: string, flavor: JsonFlavor): JsonTransformResult {
  const parsed = parseJsonText(text, flavor);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const eol = documentEol(text);
  let output = JSON.stringify(parsed.value);
  if (hasTrailingNewline(text)) output += eol;
  return { ok: true, text: output };
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Formats an array of object/array segments as a JSONPath-like string. */
export function jsonPathFor(segments: Array<string | number>): string {
  let path = "$";
  for (const segment of segments) {
    if (typeof segment === "number") {
      path += "[" + segment + "]";
      continue;
    }
    if (IDENTIFIER.test(segment)) {
      path += "." + segment;
    } else {
      path += "[" + JSON.stringify(segment) + "]";
    }
  }
  return path;
}

/** Compact JSON text for a value, used by the tree copy actions. */
export function jsonTextForValue(value: JsonValue): string {
  return JSON.stringify(value);
}
