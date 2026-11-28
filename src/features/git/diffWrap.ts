import { useSyncExternalStore } from "react";
import { isMarkdownPath } from "@/lib/language";

/**
 * Line wrapping for the diff tab, separate from the global wordWrap setting:
 * long prose lines are unreadable unwrapped in a split diff, while code
 * reviewers usually want columns kept. The choice lasts for the window
 * session (sessionStorage) and never touches settings.
 *
 * Prose (Markdown, plain text) and code keep separate choices, so turning
 * wrapping off for a .ts diff does not unwrap the next README.
 */
export type DiffWrapKind = "prose" | "code";

const STORAGE_KEY = "lume.git.diffWrap";
const PROSE_EXT = new Set(["txt", "text", "rst", "adoc", "asciidoc", "org"]);

type Choices = Partial<Record<DiffWrapKind, boolean>>;

let choices: Choices = readChoices();
const listeners = new Set<() => void>();

function readChoices(): Choices {
  try {
    const raw = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}") as Choices;
    const next: Choices = {};
    if (typeof raw.prose === "boolean") next.prose = raw.prose;
    if (typeof raw.code === "boolean") next.code = raw.code;
    return next;
  } catch {
    return {};
  }
}

export function diffWrapKind(path: string): DiffWrapKind {
  if (isMarkdownPath(path)) return "prose";
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  return PROSE_EXT.has(ext) ? "prose" : "code";
}

/** The session choice, else on for prose and the global setting for code. */
export function resolveDiffWrap(kind: DiffWrapKind, current: Choices, globalWrap: boolean): boolean {
  return current[kind] ?? (kind === "prose" ? true : globalWrap);
}

export function setDiffWrap(kind: DiffWrapKind, value: boolean): void {
  choices = { ...choices, [kind]: value };
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(choices));
  } catch {
    // Remembering the choice is best effort; this window still uses it.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every open diff tab follows a toggle made in any of them. */
export function useDiffWrap(path: string, globalWrap: boolean): { kind: DiffWrapKind; wrap: boolean } {
  const current = useSyncExternalStore(subscribe, () => choices);
  const kind = diffWrapKind(path);
  return { kind, wrap: resolveDiffWrap(kind, current, globalWrap) };
}
