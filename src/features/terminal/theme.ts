import type { ITheme } from "@xterm/xterm";

export const OUTPUT_EVENT = "lume://terminal-output";
export const EXIT_EVENT = "lume://terminal-exit";

export const MONO_STACK =
  '"JetBrains Mono Variable", "SF Mono", ui-monospace, Menlo, Consolas, monospace';

export interface TerminalOutputPayload {
  id: string;
  data: string;
}

export interface TerminalExitPayload {
  id: string;
  code: number;
}

export function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

/** xterm theme derived from the active CSS tokens at call time. */
export function terminalTheme(): ITheme {
  const background = cssVar("--code-bg", "#101218");
  const foreground = cssVar("--text", "#e9e4db");
  const selection = cssVar("--selection", foreground);
  const accent = cssVar("--accent", foreground);
  return {
    background,
    foreground,
    cursor: cssVar("--cursor", accent),
    cursorAccent: background,
    selectionBackground: selection,
    selectionForeground: foreground,
    selectionInactiveBackground: selection,
    black: cssVar("--text-3", foreground),
    red: cssVar("--syn-tag", "#e08c82"),
    green: cssVar("--syn-string", "#a8c98a"),
    yellow: cssVar("--syn-number", "#e5b179"),
    blue: cssVar("--syn-function", "#8fc0d8"),
    magenta: cssVar("--syn-keyword", "#d99ac0"),
    cyan: cssVar("--syn-type", "#c2a8e0"),
    white: foreground,
    brightBlack: cssVar("--text-3", foreground),
    brightRed: cssVar("--syn-invalid", "#e08c82"),
    brightGreen: cssVar("--syn-string", "#a8c98a"),
    brightYellow: cssVar("--syn-attribute", "#e0b36a"),
    brightBlue: cssVar("--syn-function", "#8fc0d8"),
    brightMagenta: cssVar("--syn-keyword", "#d99ac0"),
    brightCyan: cssVar("--syn-type", "#c2a8e0"),
    brightWhite: foreground,
  };
}

export function decodeBase64(data: string): Uint8Array | null {
  try {
    const binary = window.atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
