import { dirName } from "@/lib/path";
import { useAppStore } from "@/store/appStore";
import { registerNativeDropTarget, type DropPoint } from "./nativeDrop";

/**
 * Finder drops onto the explorer tree: copy the dropped entries into the
 * folder under the pointer (a folder row, the parent of a file row, or the
 * tree's root on empty space). Always a copy, never a move or an overwrite;
 * the Rust side only accepts paths from this very drop.
 */

const HIGHLIGHT = "is-drop-target";
let highlighted: HTMLElement | null = null;

function highlight(element: HTMLElement | null): void {
  if (highlighted === element) return;
  highlighted?.classList.remove(HIGHLIGHT);
  highlighted = element;
  element?.classList.add(HIGHLIGHT);
}

interface TreeDropTarget {
  dir: string;
  element: HTMLElement;
}

function findRow(tree: HTMLElement, path: string): HTMLElement | null {
  for (const row of tree.querySelectorAll<HTMLElement>("[data-path]")) {
    if (row.dataset.path === path) return row;
  }
  return null;
}

export function treeDropTarget(point: DropPoint, tree: HTMLElement): TreeDropTarget | null {
  const root = tree.dataset.treeRoot;
  if (!root) return null;
  const hit = document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>("[data-path]");
  const row = hit && tree.contains(hit) ? hit : null;
  if (!row?.dataset.path) return { dir: root, element: tree };
  if (row.dataset.kind === "dir") return { dir: row.dataset.path, element: row };
  const dir = dirName(row.dataset.path);
  return { dir, element: (dir !== root && findRow(tree, dir)) || tree };
}

let installed = false;

export function installTreeDrop(): void {
  if (installed) return;
  installed = true;
  registerNativeDropTarget("explorer-tree", {
    over(point, tree) {
      highlight(treeDropTarget(point, tree)?.element ?? null);
    },
    leave() {
      highlight(null);
    },
    drop(paths, point, tree) {
      const target = treeDropTarget(point, tree);
      if (!target || paths.length === 0) return;
      const workspaceId = tree.dataset.workspaceId || undefined;
      void useAppStore.getState().importDroppedPaths(paths, target.dir, { workspaceId });
    },
  });
}
