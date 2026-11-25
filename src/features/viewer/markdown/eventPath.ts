/**
 * Event-path lookups for the delegated click handler in useMarkdownDom.
 *
 * Notebook HTML outputs render inside open shadow roots. Their events reach a
 * listener outside retargeted to the shadow host, so `event.target.closest()`
 * cannot see the element that was clicked; the composed path still lists it.
 */

interface MatchableNode {
  matches(selector: string): boolean;
}

function isMatchable(node: unknown): node is MatchableNode {
  return (
    typeof node === "object" &&
    node !== null &&
    typeof (node as Partial<MatchableNode>).matches === "function"
  );
}

/**
 * The first node of `path` (an event's composedPath(), innermost first) that
 * matches `selector`, looking no further out than `root`.
 */
export function findInPath<T>(path: readonly unknown[], root: unknown, selector: string): T | null {
  for (const node of path) {
    if (isMatchable(node) && node.matches(selector)) return node as T;
    if (node === root) break;
  }
  return null;
}
