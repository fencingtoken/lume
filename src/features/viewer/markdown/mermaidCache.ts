/**
 * Rendered Mermaid SVG kept across re-renders of a document. Leaving the editor
 * or the source view rebuilds the Markdown DOM, and running Mermaid again for
 * every unchanged diagram costs tens of milliseconds each and flashes the
 * loading state.
 */
export interface MermaidSvgCache {
  /** The cached SVG for `key`, renamed to the render id `id`, or null. */
  get(key: string, id: string): string | null;
  set(key: string, id: string, svg: string): void;
}

export function createSvgCache(limit: number): MermaidSvgCache {
  const entries = new Map<string, { id: string; svg: string }>();
  return {
    get(key, id) {
      const entry = entries.get(key);
      if (!entry) return null;
      // Re-insert so the map order stays least recently used first.
      entries.delete(key);
      entries.set(key, entry);
      return renameDiagramId(entry.svg, entry.id, id);
    },
    set(key, id, svg) {
      entries.delete(key);
      entries.set(key, { id, svg });
      while (entries.size > limit) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
  };
}

/**
 * Mermaid scopes its CSS and marker ids with the render id, so every inserted
 * copy needs its own id: `url(#id)` resolves to the first match in the whole
 * document, and a copy inside a hidden cached viewer draws no arrowheads.
 */
export function renameDiagramId(svg: string, from: string, to: string): string {
  if (from === to) return svg;
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The lookahead keeps "lume-mermaid-1" from matching inside "lume-mermaid-12".
  return svg.replace(new RegExp(escaped + "(?![0-9])", "g"), to);
}
