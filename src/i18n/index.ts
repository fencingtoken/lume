import { useAppStore } from "@/store/appStore";
import type { Language } from "@/types";
import { en } from "./en/index";
import { zh } from "./zh/index";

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
  const value = table[key] ?? en[key];
  return interpolate(value ?? key, params);
}

export type TFn = (key: TKey, params?: TParams) => string;

export function useT(): TFn {
  const language = useAppStore((s) => s.settings.language);
  return (key: TKey, params?: TParams) => translate(language, key, params);
}

export function useLanguage(): Language {
  return useAppStore((s) => s.settings.language);
}
