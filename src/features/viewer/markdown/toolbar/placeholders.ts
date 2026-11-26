import type { MarkdownPlaceholders } from "./context";

/** Any translator taking the toolbar's placeholder keys (the app's TFn fits). */
export type PlaceholderT = (key: never) => string;

const KEYS: Record<keyof MarkdownPlaceholders, string> = {
  bold: "mdToolbar.ph.bold",
  italic: "mdToolbar.ph.italic",
  strike: "mdToolbar.ph.strike",
  code: "mdToolbar.ph.code",
  linkText: "mdToolbar.ph.linkText",
  linkUrl: "mdToolbar.ph.linkUrl",
  heading: "mdToolbar.ph.heading",
  listItem: "mdToolbar.ph.listItem",
  quote: "mdToolbar.ph.quote",
  math: "mdToolbar.ph.math",
  mathBlock: "mdToolbar.ph.mathBlock",
  tableColumn: "mdToolbar.ph.tableColumn",
};

/** Localised placeholder table from the app translator. */
export function placeholdersFor(t: PlaceholderT): MarkdownPlaceholders {
  const call = t as unknown as (key: string) => string;
  const out = {} as MarkdownPlaceholders;
  for (const [field, key] of Object.entries(KEYS)) out[field as keyof MarkdownPlaceholders] = call(key);
  return out;
}
