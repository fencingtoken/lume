import type { ReferenceLocation } from "@/features/codeintel/provider/definitionProvider";

export interface ReferenceGroup {
  path: string;
  /** File name. */
  file: string;
  /** Workspace-relative folder or package path; empty at a root. */
  folder: string;
  external: boolean;
  /** Rows with their index in the flat (keyboard) order. */
  rows: { item: ReferenceLocation; index: number }[];
}

/** The reference at the lookup site: same file, overlapping the identifier. */
export function currentReferenceIndex(
  items: readonly ReferenceLocation[],
  path: string,
  from: number,
  to: number,
): number {
  return items.findIndex((item) => item.path === path && item.from < to && item.to > from);
}

/** Folder part of a location detail ("pkg/x.go:3" -> "pkg", "net/http · c.go:5" -> "net/http"). */
function folderOf(detail: string, file: string): string {
  const dot = detail.indexOf(" · ");
  if (dot >= 0) return detail.slice(0, dot);
  const withoutLine = detail.replace(/:\d+$/, "");
  return withoutLine.endsWith("/" + file) ? withoutLine.slice(0, -file.length - 1) : "";
}

/**
 * Groups references by file, keeping the provider's order (workspace first,
 * then path and offset). Row indices follow that order, so arrow keys walk
 * the list top to bottom.
 */
export function groupReferences(items: readonly ReferenceLocation[]): ReferenceGroup[] {
  const groups: ReferenceGroup[] = [];
  const byPath = new Map<string, ReferenceGroup>();
  items.forEach((item, index) => {
    let group = byPath.get(item.path);
    if (!group) {
      const file = item.path.slice(item.path.lastIndexOf("/") + 1);
      group = { path: item.path, file, folder: folderOf(item.detail, file), external: item.external, rows: [] };
      byPath.set(item.path, group);
      groups.push(group);
    }
    group.rows.push({ item, index });
  });
  // Rows are numbered in display order: a file seen again later joins its group.
  let next = 0;
  for (const group of groups) for (const row of group.rows) row.index = next++;
  return groups;
}

/** Splits a preview around the first whole-word occurrence of name. */
export function previewParts(preview: string, name: string): [string, string, string] {
  if (name) {
    const pattern = new RegExp("(^|[^\\w])(" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")(?![\\w])");
    const match = pattern.exec(preview);
    if (match) {
      const start = match.index + match[1].length;
      return [preview.slice(0, start), name, preview.slice(start + name.length)];
    }
  }
  return [preview, "", ""];
}
