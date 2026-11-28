export const isTauri: boolean =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";

export const platform: "macos" | "windows" | "linux" = /Mac|iPhone|iPad/.test(ua)
  ? "macos"
  : /Win/.test(ua)
    ? "windows"
    : "linux";

export const isMac = platform === "macos";

const MOD = isMac ? "⌘" : "Ctrl+";
const ALT = isMac ? "⌥" : "Alt+";
const SHIFT = isMac ? "⇧" : "Shift+";

/**
 * Formats a shortcut spec like "mod+shift+f" into a platform-aware label.
 */
export function shortcut(spec: string): string {
  const parts = spec.toLowerCase().split("+").filter(Boolean);
  let out = "";
  for (const part of parts) {
    if (part === "mod") out += MOD;
    else if (part === "ctrl") out += isMac ? "⌃" : "Ctrl+";
    else if (part === "alt") out += ALT;
    else if (part === "shift") out += SHIFT;
    else if (part === "enter") out += isMac ? "↵" : "Enter";
    else if (part === "escape") out += "Esc";
    else if (part === "tab") out += "Tab";
    else if (part === "space") out += "Space";
    else if (part === "click") out += "Click";
    else if (part === "hover") out += "Hover";
    else if (part === "up") out += "↑";
    else if (part === "down") out += "↓";
    else if (part === "left") out += "←";
    else if (part === "right") out += "→";
    else out += part.toUpperCase();
  }
  return out;
}

/**
 * Rewrites macOS shortcut glyphs in prose ("save with ⌘S", "⌘↵", "⌘= / ⌘-")
 * as PC key names ("Ctrl+S", "Ctrl+Enter", "Ctrl+= / Ctrl+-"), modifiers in
 * the Ctrl, Alt, Shift order. ⌘ and ⌃ both become Ctrl: Lume's "mod" is Ctrl
 * off macOS.
 */
export function pcShortcutText(text: string): string {
  return text.replace(/([⌘⌃⌥⇧]+)(↵?)|↵/g, (match: string, mods: string | undefined, enter: string | undefined) => {
    const held = new Set(mods ?? "");
    let out = "";
    if (held.has("⌘") || held.has("⌃")) out += "Ctrl+";
    if (held.has("⌥")) out += "Alt+";
    if (held.has("⇧")) out += "Shift+";
    if (enter || match === "↵") out += "Enter";
    return out;
  });
}

/** Shortcut glyphs in UI text as this platform writes them. */
export function platformShortcutText(text: string): string {
  return isMac ? text : pcShortcutText(text);
}

/** Native AppKit panels follow the macOS locale, not Lume's language setting. */
export function nativeDialogTitle(zh: string, en: string): string {
  try {
    return navigator.language.toLowerCase().startsWith("zh") ? zh : en;
  } catch {
    return en;
  }
}

export function isModPressed(event: KeyboardEvent | React.KeyboardEvent): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}
