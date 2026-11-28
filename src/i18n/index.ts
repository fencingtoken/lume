import { useAppStore } from "@/store/appStore";
import type { Language } from "@/types";
import { en } from "./en/index";
import { zh } from "./zh/index";
import { WINDOWS_TEXT } from "./windows";
import { platform, platformShortcutText } from "@/lib/platform";

export type TKey = keyof typeof en;
export type TParams = Record<string, string | number>;

const dictionaries: Record<Language, Record<TKey, string>> = { en, zh };

function interpolate(text: string, params?: TParams): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in params ? String(params[key]) : match,
  );
}

export function translate(lang: Language, key: TKey, params?: TParams): string {
  const table = dictionaries[lang] ?? en;
  const windows = platform === "windows" ? (WINDOWS_TEXT[lang] ?? WINDOWS_TEXT.en)[key] : undefined;
  const value = windows ?? table[key] ?? en[key];
  return interpolate(platformShortcutText(value ?? key), params);
}

export type TFn = (key: TKey, params?: TParams) => string;

// One translator per language, so `t` keeps its identity across renders and
// hooks that list it as a dependency only re-run when the language changes.
const translators = new Map<Language, TFn>();

function translatorFor(language: Language): TFn {
  let t = translators.get(language);
  if (!t) {
    t = (key: TKey, params?: TParams) => translate(language, key, params);
    translators.set(language, t);
  }
  return t;
}

export function useT(): TFn {
  const language = useAppStore((s) => s.settings.language);
  return translatorFor(language);
}

export function useLanguage(): Language {
  return useAppStore((s) => s.settings.language);
}
