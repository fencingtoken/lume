/**
 * Pure text matcher + CSS Custom Highlight API helper for read-only DOM
 * surfaces (rendered Markdown, Notebook, Word, Spreadsheet).
 *
 * Walking text nodes builds a flat text buffer and an offset table without
 * mutating the DOM, so Mermaid diagrams, KaTeX, delegated click handlers and
 * virtualized cells stay intact.
 */

export interface FindMatcherOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}

export interface TextSpanMatch {
  start: number;
  end: number;
}

export const DOM_FIND_MATCH_CAP = 1000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code > 127
  );
}

function matchesWholeWord(haystack: string, start: number, end: number): boolean {
  if (start > 0 && isWordChar(haystack.charCodeAt(start - 1)) && isWordChar(haystack.charCodeAt(start))) {
    return false;
  }
  if (end < haystack.length && isWordChar(haystack.charCodeAt(end - 1)) && isWordChar(haystack.charCodeAt(end))) {
    return false;
  }
  return true;
}

export function compileFindRegex(
  query: string,
  options: FindMatcherOptions,
): { regex: RegExp | null; invalid: boolean } {
  if (!query) return { regex: null, invalid: false };
  const source = options.regexp ? query : escapeRegExp(query);
  const flags = options.caseSensitive ? "gu" : "giu";
  try {
    return { regex: new RegExp(source, flags), invalid: false };
  } catch {
    return { regex: null, invalid: true };
  }
}

export function findTextMatches(
  text: string,
  query: string,
  options: FindMatcherOptions,
  cap = DOM_FIND_MATCH_CAP,
): { matches: TextSpanMatch[]; capped: boolean; invalid: boolean } {
  const compiled = compileFindRegex(query, options);
  if (compiled.invalid || !compiled.regex) {
    return { matches: [], capped: false, invalid: compiled.invalid };
  }
  const regex = compiled.regex;
  const matches: TextSpanMatch[] = [];
  let capped = false;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (end === start) {
      regex.lastIndex = start + 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    if (!options.wholeWord || matchesWholeWord(text, start, end)) {
      matches.push({ start, end });
      if (matches.length >= cap) {
        capped = true;
        break;
      }
    }
  }
  return { matches, capped, invalid: false };
}

interface IndexedNode {
  node: Text;
  start: number;
  end: number;
}

const SKIP_SELECTOR = "script, style, noscript, template, .md-mermaid__src, [aria-hidden='true']";

function collectTextNodes(root: HTMLElement): { text: string; nodes: IndexedNode[] } {
  const nodes: IndexedNode[] = [];
  const chunks: string[] = [];
  let cursor = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let current: Node | null;
  while ((current = walker.nextNode()) !== null) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? "";
    if (!value) continue;
    const start = cursor;
    cursor += value.length;
    nodes.push({ node: textNode, start, end: cursor });
    chunks.push(value);
  }
  return { text: chunks.join(""), nodes };
}

function locateOffset(nodes: IndexedNode[], offset: number, preferEnd: boolean): { node: Text; offset: number } | null {
  if (nodes.length === 0) return null;
  let lo = 0;
  let hi = nodes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = nodes[mid]!;
    if (offset < item.start) {
      hi = mid - 1;
    } else if (offset > item.end || (!preferEnd && offset === item.end && mid + 1 < nodes.length)) {
      lo = mid + 1;
    } else {
      return { node: item.node, offset: offset - item.start };
    }
  }
  const last = nodes[nodes.length - 1]!;
  return { node: last.node, offset: last.end - last.start };
}

export function collectDomRanges(
  root: HTMLElement,
  query: string,
  options: FindMatcherOptions,
): { ranges: Range[]; capped: boolean; invalid: boolean } {
  if (!query) return { ranges: [], capped: false, invalid: false };
  const { text, nodes } = collectTextNodes(root);
  const found = findTextMatches(text, query, options);
  if (found.invalid || found.matches.length === 0) {
    return { ranges: [], capped: found.capped, invalid: found.invalid };
  }
  const ranges: Range[] = [];
  for (const span of found.matches) {
    const from = locateOffset(nodes, span.start, false);
    const to = locateOffset(nodes, span.end, true);
    if (!from || !to) continue;
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    ranges.push(range);
  }
  return { ranges, capped: found.capped, invalid: false };
}

const HIGHLIGHT_ALL = "lume-find-match";
const HIGHLIGHT_CURRENT = "lume-find-current";

interface CssHighlightRegistry {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

function highlightRegistry(): { reg: CssHighlightRegistry; Ctor: new (...ranges: AbstractRange[]) => unknown } | null {
  const g = globalThis as unknown as {
    CSS?: { highlights?: CssHighlightRegistry };
    Highlight?: new (...ranges: AbstractRange[]) => unknown;
  };
  if (!g.CSS?.highlights || typeof g.Highlight !== "function") return null;
  return { reg: g.CSS.highlights, Ctor: g.Highlight };
}

let activeOwner: symbol | null = null;

export function paintDomHighlights(owner: symbol, ranges: Range[], activeIndex: number): void {
  const api = highlightRegistry();
  if (!api) return;
  activeOwner = owner;
  if (ranges.length === 0) {
    api.reg.delete(HIGHLIGHT_ALL);
    api.reg.delete(HIGHLIGHT_CURRENT);
    return;
  }
  const others = ranges.filter((_, idx) => idx !== activeIndex);
  if (others.length > 0) api.reg.set(HIGHLIGHT_ALL, new api.Ctor(...others));
  else api.reg.delete(HIGHLIGHT_ALL);
  const current = ranges[activeIndex];
  if (current) api.reg.set(HIGHLIGHT_CURRENT, new api.Ctor(current));
  else api.reg.delete(HIGHLIGHT_CURRENT);
}

export function clearDomHighlights(owner: symbol): void {
  if (activeOwner !== owner) return;
  activeOwner = null;
  const api = highlightRegistry();
  if (!api) return;
  api.reg.delete(HIGHLIGHT_ALL);
  api.reg.delete(HIGHLIGHT_CURRENT);
}

export function scrollRangeIntoScroller(range: Range, scroller: HTMLElement | null): void {
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    const el = range.startContainer.parentElement;
    el?.scrollIntoView({ block: "center", inline: "nearest" });
    return;
  }
  if (!scroller) return;
  const hostRect = scroller.getBoundingClientRect();
  const marginY = Math.min(80, hostRect.height * 0.25);
  if (rect.top < hostRect.top + marginY || rect.bottom > hostRect.bottom - marginY) {
    const targetTop = scroller.scrollTop + (rect.top - hostRect.top) - hostRect.height / 2 + rect.height / 2;
    scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "auto" });
  }
  const marginX = 36;
  if (rect.left < hostRect.left + marginX || rect.right > hostRect.right - marginX) {
    const targetLeft = scroller.scrollLeft + (rect.left - hostRect.left) - hostRect.width / 2 + rect.width / 2;
    scroller.scrollTo({ left: Math.max(0, targetLeft), behavior: "auto" });
  }
}
