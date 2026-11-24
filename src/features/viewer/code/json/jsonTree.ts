import { jsonPathFor, type JsonValue } from "./jsonUtils";

export type JsonNodeType = "object" | "array" | "string" | "number" | "boolean" | "null";

export interface JsonTreeNode {
  id: string;
  /** JSONPath-like path, e.g. $.items[3].name. */
  path: string;
  /** Raw key/index for objects and arrays, null for the root. */
  key: string | null;
  /** Display label for the key: object key, [index], or $ for the root. */
  keyLabel: string;
  type: JsonNodeType;
  /** Compact, truncated primitive preview; null for containers. */
  primitive: string | null;
  /** Number of children in the original value (may exceed rendered children when capped). */
  childCount: number;
  children: JsonTreeNode[];
  depth: number;
  /** The decoded value, kept for copy-value and search. */
  value: JsonValue;
  /** Lower-cased key + type + primitive value, used by the tree search. */
  searchText: string;
}

export interface JsonTreeModel {
  root: JsonTreeNode;
  nodeCount: number;
  truncated: boolean;
}

export const MAX_TREE_NODES = 20000;
export const MAX_TREE_DEPTH = 256;
export const MAX_VISIBLE_ROWS = 2000;

function nodeTypeOf(value: JsonValue): JsonNodeType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "object";
  }
}

function primitiveLabel(value: JsonValue, type: JsonNodeType): string | null {
  if (type === "object" || type === "array" || type === "null") return null;
  const text = type === "string" ? JSON.stringify(value) : String(value);
  if (text.length <= 120) return text;
  return text.slice(0, 116) + (type === "string" ? '\u2026"' : "\u2026");
}

function searchableText(key: string | null, type: JsonNodeType, value: JsonValue): string {
  const parts: string[] = [];
  if (key) parts.push(key);
  parts.push(type);
  if (type === "null") {
    parts.push("null");
  } else if (type !== "object" && type !== "array") {
    parts.push(JSON.stringify(value));
  }
  return parts.join(" ").toLowerCase();
}

/**
 * Converts a decoded JSON value into a renderable node tree. Very large
 * structures are capped at MAX_TREE_NODES nodes; the UI shows a notice when
 * that happens and additionally caps visible rows while flattening.
 */
export function buildJsonTree(value: JsonValue): JsonTreeModel {
  let nodeCount = 0;
  let truncated = false;

  const buildNode = (
    input: JsonValue,
    key: string | null,
    isArrayIndex: boolean,
    segments: Array<string | number>,
    depth: number,
  ): JsonTreeNode => {
    nodeCount += 1;
    const type = nodeTypeOf(input);
    const path = jsonPathFor(segments);
    const children: JsonTreeNode[] = [];
    let childCount = 0;

    if (type === "array") {
      const list = input as JsonValue[];
      childCount = list.length;
      if (depth >= MAX_TREE_DEPTH) {
        if (childCount > 0) truncated = true;
      } else {
        for (let index = 0; index < list.length; index += 1) {
          if (nodeCount >= MAX_TREE_NODES) {
            truncated = true;
            break;
          }
          children.push(buildNode(list[index], String(index), true, [...segments, index], depth + 1));
        }
      }
    } else if (type === "object") {
      const record = input as { [key: string]: JsonValue };
      const keys = Object.keys(record);
      childCount = keys.length;
      if (depth >= MAX_TREE_DEPTH) {
        if (childCount > 0) truncated = true;
      } else {
        for (const childKey of keys) {
          if (nodeCount >= MAX_TREE_NODES) {
            truncated = true;
            break;
          }
          children.push(buildNode(record[childKey], childKey, false, [...segments, childKey], depth + 1));
        }
      }
    }

    return {
      id: path,
      path,
      key,
      keyLabel: key === null ? "$" : isArrayIndex ? "[" + key + "]" : key,
      type,
      primitive: primitiveLabel(input, type),
      childCount,
      children,
      depth,
      value: input,
      searchText: searchableText(key, type, input),
    };
  };

  const root = buildNode(value, null, false, [], 0);
  return { root, nodeCount, truncated };
}

/**
 * IDs expanded by default: the root, plus small containers in the first two
 * levels. Large arrays stay collapsed so opening a 600-item file is instant.
 */
export function defaultExpandedIds(root: JsonTreeNode): Set<string> {
  const ids = new Set<string>();
  const visit = (node: JsonTreeNode, depth: number) => {
    if (!node.children.length) return;
    if (depth > 2) return;
    if (depth === 0 || node.childCount <= 12) {
      ids.add(node.id);
      for (const child of node.children) visit(child, depth + 1);
    }
  };
  visit(root, 0);
  return ids;
}

/** Every container id in the tree, capped so "expand all" cannot go unbounded. */
export function collectExpandableIds(root: JsonTreeNode, limit = MAX_TREE_NODES): Set<string> {
  const ids = new Set<string>();
  const stack: JsonTreeNode[] = [root];
  while (stack.length > 0 && ids.size < limit) {
    const node = stack.pop() as JsonTreeNode;
    if (!node.children.length) continue;
    ids.add(node.id);
    for (const child of node.children) stack.push(child);
  }
  return ids;
}

export interface JsonTreeRow {
  node: JsonTreeNode;
  depth: number;
  expandable: boolean;
  expanded: boolean;
}

export interface JsonTreeFlattenOptions {
  expanded: ReadonlySet<string>;
  query: string;
  limit?: number;
}

export interface JsonTreeRows {
  rows: JsonTreeRow[];
  capped: boolean;
  matchCount: number;
  /** True when search forced containers open. */
  filtering: boolean;
}

interface FilterInfo {
  self: boolean;
  keep: boolean;
  forced: boolean;
}

/**
 * Flattens the tree into visible rows, honouring the expanded set and an
 * optional key/value filter. Filter matches force their ancestor chain open
 * and matched containers expand themselves, so results are immediately visible.
 */
export function flattenJsonTree(root: JsonTreeNode, options: JsonTreeFlattenOptions): JsonTreeRows {
  const limit = options.limit ?? MAX_VISIBLE_ROWS;
  const query = options.query.trim().toLowerCase();
  const cache = new Map<string, FilterInfo>();
  let matchCount = 0;

  const analyze = (node: JsonTreeNode): FilterInfo => {
    const cached = cache.get(node.id);
    if (cached) return cached;
    const self = Boolean(query) && node.searchText.includes(query);
    if (self) matchCount += 1;
    let keepChild = false;
    for (const child of node.children) {
      const info = analyze(child);
      if (info.keep) keepChild = true;
    }
    // Every container on the path to a match is force-expanded, including
    // containers that only contain a match deeper down.
    const forced = Boolean(query) && ((self && node.children.length > 0) || keepChild);
    const info: FilterInfo = { self, keep: !query || self || keepChild, forced };
    cache.set(node.id, info);
    return info;
  };
  analyze(root);

  const rows: JsonTreeRow[] = [];
  let capped = false;

  const visit = (node: JsonTreeNode, depth: number) => {
    if (capped) return;
    const info = cache.get(node.id) as FilterInfo;
    if (query && !info.keep) return;
    if (rows.length >= limit) {
      capped = true;
      return;
    }
    const expandable = node.children.length > 0;
    const expanded = expandable && (options.expanded.has(node.id) || info.forced);
    rows.push({ node, depth, expandable, expanded });
    if (!expandable || !expanded) return;
    for (const child of node.children) {
      visit(child, depth + 1);
      if (capped) return;
    }
  };
  visit(root, 0);

  return { rows, capped, matchCount, filtering: Boolean(query) };
}
