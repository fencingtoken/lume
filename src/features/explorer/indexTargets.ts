import type { Workspace } from "@/types";
import { rootsOf } from "@/store/workspaceRoots";

/** One folder the index walks, and the prefix its paths carry in the results. */
export interface IndexTarget {
  /** "" for a single folder; "<root name>/" for each root of a group. */
  prefix: string;
  path: string;
}

/**
 * Folders to index: the workspace folder, or every available root of a
 * `.code-workspace` group with its name as a path prefix (as in quick open).
 * Two roots with the same name get "name (2)/" so every hit maps back.
 */
export function indexTargets(workspace: Workspace | null): IndexTarget[] {
  if (!workspace || workspace.kind === "file") return [];
  if (workspace.kind !== "workspace") return [{ prefix: "", path: workspace.path }];
  const used = new Map<string, number>();
  const targets: IndexTarget[] = [];
  for (const root of rootsOf(workspace)) {
    if (root.available === false) continue;
    const base = root.name || root.path;
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);
    targets.push({ prefix: (seen > 1 ? base + " (" + seen + ")" : base) + "/", path: root.path });
  }
  return targets;
}

/** Absolute path for an index hit (a prefixed path in a group). */
export function resolveIndexPath(targets: readonly IndexTarget[], hit: string): string | null {
  // Longest prefix first: "app/" must not capture a hit of "app (2)/".
  const ordered = [...targets].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const target of ordered) {
    if (!hit.startsWith(target.prefix)) continue;
    return target.path.replace(/\/+$/, "") + "/" + hit.slice(target.prefix.length);
  }
  return null;
}
