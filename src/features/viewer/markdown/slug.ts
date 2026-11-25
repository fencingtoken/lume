/**
 * Stable, CJK-safe heading slugs.
 *
 * GitHub keeps CJK characters in heading ids; so do we. The output only ever
 * contains letters, numbers, hyphens and underscores, which keeps ids valid as
 * CSS selectors, URL fragments and `getElementById` targets.
 */

const STRIP_MARKUP = /<[^>]*>/g;
const MD_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const MD_EMPHASIS = /[`*_~^=|]/g;
const UNSAFE = /[^\p{L}\p{N}\-_]+/gu;

export function slugifyHeading(text: string): string {
  const base = text
    .trim()
    .normalize("NFKC")
    .replace(STRIP_MARKUP, "")
    .replace(MD_LINK, "$1")
    .replace(MD_EMPHASIS, "")
    .replace(/[\s\u3000]+/g, "-")
    .replace(UNSAFE, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return base || "section";
}

/**
 * Comparison key for a link fragment. Links written for GitHub keep
 * underscores, repeated hyphens and capitals ("#max_tokens", "#install--run")
 * that our ids drop, so fragments and ids are compared in slugified form.
 */
export function anchorKey(anchor: string): string {
  return slugifyHeading(anchor);
}

/** The id a link fragment points at: an exact id first, then a tolerant match. */
export function matchAnchor(anchor: string, ids: readonly string[]): string | null {
  if (!anchor) return null;
  if (ids.includes(anchor)) return anchor;
  const key = anchorKey(anchor);
  return ids.find((id) => anchorKey(id) === key) ?? null;
}

export type Slugger = (text: string) => string;

/** Creates a slugger that de-duplicates repeated headings within one render. */
export function createSlugger(prefix = ""): Slugger {
  const seen = new Map<string, number>();
  return (text: string) => {
    const base = prefix + slugifyHeading(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : base + "-" + count;
  };
}
