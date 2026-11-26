import type { TKey } from "@/i18n";
import type { Workspace } from "@/types";
import { pathKey, pathOwnerIn, resolvePathOwner } from "@/store/workspaceRoots";

/** A dropped entry as described by the backend (`os_drop_describe`). */
export interface DroppedEntry {
  path: string;
  name: string;
  kind: "file" | "dir";
}

/** What a Finder drop on the preview area does with one entry. */
export type DropPlan =
  /** Folder not open yet: add it as a workspace and switch to it. */
  | { action: "add-workspace"; path: string; name: string }
  /** Folder is already an open workspace: switch, never add twice. */
  | { action: "switch-workspace"; path: string; name: string; workspaceId: string }
  /** Folder inside an open workspace: switch there and reveal it in the tree. */
  | { action: "reveal-folder"; path: string; name: string; workspaceId: string }
  /** File inside an open workspace: open it as a kept tab there. */
  | { action: "open-file"; path: string; name: string; workspaceId: string }
  /** File outside every workspace: read-only "outside" tab in the current workspace. */
  | { action: "open-outside"; path: string; name: string; workspaceId: string }
  /** File outside every workspace and none is current: standalone file (⌘⇧O). */
  | { action: "open-standalone"; path: string; name: string };

/** Folder and multi-root workspaces only; a standalone file card owns no folder. */
function folderWorkspaces(workspaces: Workspace[]): Workspace[] {
  return workspaces.filter((workspace) => workspace.kind !== "file");
}

export function planDrop(
  entry: DroppedEntry,
  workspaces: Workspace[],
  activeWorkspaceId: string | null,
): DropPlan {
  const { path, name } = entry;
  const folders = folderWorkspaces(workspaces);
  if (entry.kind === "dir") {
    const exact = folders.find(
      (workspace) => workspace.kind !== "workspace" && pathKey(workspace.path) === pathKey(path),
    );
    if (exact) return { action: "switch-workspace", path, name, workspaceId: exact.id };
    const owner = resolvePathOwner(folders, path, activeWorkspaceId);
    if (owner) {
      // A root of a multi-root group is "already open": switching shows it.
      const isRoot = pathKey(owner.rootPath) === pathKey(path);
      return isRoot
        ? { action: "switch-workspace", path, name, workspaceId: owner.workspace.id }
        : { action: "reveal-folder", path, name, workspaceId: owner.workspace.id };
    }
    return { action: "add-workspace", path, name };
  }
  const owner = resolvePathOwner(folders, path, activeWorkspaceId);
  if (owner) return { action: "open-file", path, name, workspaceId: owner.workspace.id };
  const standalone = workspaces.find((workspace) => workspace.kind === "file" && pathOwnerIn(workspace, path));
  if (standalone) return { action: "open-file", path, name, workspaceId: standalone.id };
  const active = workspaces.find((workspace) => workspace.id === activeWorkspaceId);
  if (active) return { action: "open-outside", path, name, workspaceId: active.id };
  return { action: "open-standalone", path, name };
}

/** Overlay title for a drag: i18n key + params, computed from the plans. */
export function dropOverlayTitle(plans: DropPlan[]): { key: TKey; params?: Record<string, string | number> } {
  if (plans.length === 0) return { key: "explorer.drop.open" };
  if (plans.length > 1) {
    const files = plans.every((plan) => plan.action.startsWith("open-"));
    return { key: files ? "explorer.drop.openFiles" : "explorer.drop.openItems", params: { count: plans.length } };
  }
  const plan = plans[0];
  switch (plan.action) {
    case "add-workspace":
      return { key: "explorer.drop.addWorkspace", params: { name: plan.name } };
    case "switch-workspace":
      return { key: "explorer.drop.switchWorkspace", params: { name: plan.name } };
    case "reveal-folder":
      return { key: "explorer.drop.revealFolder", params: { name: plan.name } };
    default:
      return { key: "explorer.drop.openFile", params: { name: plan.name } };
  }
}
