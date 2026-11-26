import type { DarkThemeId, LightThemeId, ThemeId, ThemePreference } from "@/types";

export interface ThemeDefinition {
  id: ThemeId;
  mode: "light" | "dark";
  labelKey: "settings.theme.paper" | "settings.theme.linen" | "settings.theme.ink" | "settings.theme.slate";
  descKey:
    | "settings.theme.paperDesc"
    | "settings.theme.linenDesc"
    | "settings.theme.inkDesc"
    | "settings.theme.slateDesc";
  accent: string;
  background: string;
}

export const THEMES: ThemeDefinition[] = [
  {
    id: "paper",
    mode: "light",
    labelKey: "settings.theme.paper",
    descKey: "settings.theme.paperDesc",
    accent: "#9a4f13",
    background: "#f4efe6",
  },
  {
    id: "linen",
    mode: "light",
    labelKey: "settings.theme.linen",
    descKey: "settings.theme.linenDesc",
    accent: "#1f706c",
    background: "#f1f3f5",
  },
  {
    id: "ink",
    mode: "dark",
    labelKey: "settings.theme.ink",
    descKey: "settings.theme.inkDesc",
    accent: "#e3a267",
    background: "#0e1015",
  },
  {
    id: "slate",
    mode: "dark",
    labelKey: "settings.theme.slate",
    descKey: "settings.theme.slateDesc",
    accent: "#6aa6e0",
    background: "#0b0f14",
  },
];

export const THEME_IDS = THEMES.map((theme) => theme.id);

/** Themes "Follow system" may use for a light / dark appearance. */
export const LIGHT_THEME_IDS = THEMES.filter((theme) => theme.mode === "light").map((theme) => theme.id) as LightThemeId[];
export const DARK_THEME_IDS = THEMES.filter((theme) => theme.mode === "dark").map((theme) => theme.id) as DarkThemeId[];

/**
 * "Follow system" defaults to the two neutral themes: linen for a light
 * appearance and slate for a dark one. Paper / ink can be paired in Settings.
 */
export const DEFAULT_SYSTEM_LIGHT_THEME: LightThemeId = "linen";
export const DEFAULT_SYSTEM_DARK_THEME: DarkThemeId = "slate";

/** The light / dark pair "Follow system" switches between (AppSettings fields). */
export interface SystemThemePairing {
  systemLightTheme?: unknown;
  systemDarkTheme?: unknown;
}

export function normalizeSystemLightTheme(value: unknown): LightThemeId {
  return LIGHT_THEME_IDS.includes(value as LightThemeId) ? (value as LightThemeId) : DEFAULT_SYSTEM_LIGHT_THEME;
}

export function normalizeSystemDarkTheme(value: unknown): DarkThemeId {
  return DARK_THEME_IDS.includes(value as DarkThemeId) ? (value as DarkThemeId) : DEFAULT_SYSTEM_DARK_THEME;
}

export function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Whether macOS "Increase contrast" (prefers-contrast: more) is on. */
export function systemPrefersMoreContrast(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-contrast: more)").matches;
}

/**
 * The theme to show. "Follow system" picks the pairing's light or dark theme
 * (invalid or missing pairing values fall back to linen / slate); `prefersDark`
 * defaults to the current system appearance.
 */
export function resolveTheme(
  preference: ThemePreference,
  pairing: SystemThemePairing = {},
  prefersDark: boolean = systemPrefersDark(),
): ThemeId {
  if (preference !== "system") return preference;
  return prefersDark ? normalizeSystemDarkTheme(pairing.systemDarkTheme) : normalizeSystemLightTheme(pairing.systemLightTheme);
}

export function themeMode(themeId: ThemeId): "light" | "dark" {
  return THEMES.find((theme) => theme.id === themeId)?.mode ?? "dark";
}

export function applyTheme(preference: ThemePreference, pairing: SystemThemePairing = {}): ThemeId {
  const themeId = resolveTheme(preference, pairing);
  const root = document.documentElement;
  root.dataset.theme = themeId;
  root.dataset.mode = themeMode(themeId);
  root.style.colorScheme = themeMode(themeId);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", THEMES.find((theme) => theme.id === themeId)?.background ?? "#f1f3f5");
  }
  return themeId;
}

/** Mirror "Increase contrast" onto :root[data-contrast="more"] (tokens.css). */
export function applyContrast(more: boolean): void {
  const root = document.documentElement;
  if (more) root.dataset.contrast = "more";
  else delete root.dataset.contrast;
}
