import type { CodeSymbol } from "@/features/codeintel/symbols";

export interface HierarchicalItem {
  id: string;
  depth: number;
  text: string;
  detail?: string;
}

export interface VisibleOutlineEntry<T extends HierarchicalItem> {
  item: T;
  hasChildren: boolean;
  collapsed: boolean;
}

/** Find the deepest/latest symbol at or before `line` (1-based). */
export function activeSymbolForLine(symbols: readonly CodeSymbol[], line: number): string | null {
  if (symbols.length === 0) return null;
  let best: CodeSymbol | null = null;
  for (const sym of symbols) {
    if (sym.line <= line) {
      if (!best || sym.line >= best.line) best = sym;
    }
  }
  return (best ?? symbols[0])?.id ?? null;
}

/**
 * Computes which rows of an indented outline are visible given `filter` and
 * `collapsedIds`. When `filter` is non-empty, matching items and their
 * ancestor chain are shown (folding is temporarily ignored).
 */
export function visibleOutlineItems<T extends HierarchicalItem>(
  items: readonly T[],
  filter: string,
  collapsedIds: ReadonlySet<string>,
): VisibleOutlineEntry<T>[] {
  const n = items.length;
  if (n === 0) return [];
  const hasChildren = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n - 1; i += 1) {
    if (items[i + 1]!.depth > items[i]!.depth) hasChildren[i] = true;
  }

  const needle = filter.trim().toLowerCase();
  if (needle) {
    const keep = new Array<boolean>(n).fill(false);
    // Ancestor stack of indices by depth
    const ancestors: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const item = items[i]!;
      while (ancestors.length > 0 && items[ancestors[ancestors.length - 1]!]!.depth >= item.depth) {
        ancestors.pop();
      }
      const hay = (item.text + " " + (item.detail ?? "")).toLowerCase();
      if (hay.includes(needle)) {
        keep[i] = true;
        for (const anc of ancestors) keep[anc] = true;
      }
      ancestors.push(i);
    }
    const out: VisibleOutlineEntry<T>[] = [];
    for (let i = 0; i < n; i += 1) {
      if (keep[i]) {
        out.push({ item: items[i]!, hasChildren: false, collapsed: false });
      }
    }
    return out;
  }

  const out: VisibleOutlineEntry<T>[] = [];
  let skipBelowDepth: number | null = null;
  for (let i = 0; i < n; i += 1) {
    const item = items[i]!;
    if (skipBelowDepth !== null) {
      if (item.depth > skipBelowDepth) continue;
      skipBelowDepth = null;
    }
    const collapsed = hasChildren[i]! && collapsedIds.has(item.id);
    out.push({ item, hasChildren: hasChildren[i]!, collapsed });
    if (collapsed) skipBelowDepth = item.depth;
  }
  return out;
}
