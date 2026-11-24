import type { ThemeId, ThemePreference } from "@/types";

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
    accent: "#b0632c",
    background: "#f4efe6",
  },
  {
    id: "linen",
    mode: "light",
    labelKey: "settings.theme.linen",
    descKey: "settings.theme.linenDesc",
    accent: "#2f7d78",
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

export function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(preference: ThemePreference): ThemeId {
  // "Follow system" deliberately maps to the two neutral themes: linen for
  // light appearance and slate for dark. Paper/ink stay available as manual
  // choices but are not the system defaults.
  if (preference === "system") return systemPrefersDark() ? "slate" : "linen";
  return preference;
}

export function themeMode(themeId: ThemeId): "light" | "dark" {
  return THEMES.find((theme) => theme.id === themeId)?.mode ?? "dark";
}

export function applyTheme(preference: ThemePreference): ThemeId {
  const themeId = resolveTheme(preference);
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
