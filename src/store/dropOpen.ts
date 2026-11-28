import type { Workspace } from "@/types";
import { api } from "@/lib/ipc";
import { dirName } from "@/lib/path";
import { requestExplorerFocus } from "@/lib/explorerFocus";
import type { AppState } from "@/store/appState";
import { planDrop, type DroppedEntry, type DropPlan } from "@/store/dropRouting";
import { schedulePersist } from "@/store/persistence";
import type { StoreGet, StoreSet } from "@/store/types";
import { expandPathIn, isSameOrInside, rootsOf } from "@/store/workspaceRoots";

/** Expand `path` and every folder above it inside its owning root. */
export function expandChain(expanded: AppState["expanded"], workspace: Workspace, path: string): AppState["expanded"] {
  const root = rootsOf(workspace).find((item) => isSameOrInside(path, item.path));
  if (!root) return expanded;
  const chain: string[] = [];
  for (let current = path; current !== root.path && isSameOrInside(current, root.path); current = dirName(current)) {
    chain.unshift(current);
    if (dirName(current) === current) break;
  }
  return chain.reduce((acc, dir) => expandPathIn(acc, workspace, dir), expanded);
}

/** Show `path` in the explorer of `workspaceId`: expand its folders, scroll and focus it. */
function revealInTree(get: StoreGet, set: StoreSet, workspaceId: string, path: string, expandSelf: boolean): void {
  const workspace = get().workspaces.find((item) => item.id === workspaceId);
  if (!workspace) return;
  set((state) => ({
    expanded: expandChain(state.expanded, workspace, expandSelf ? path : dirName(path)),
    sidebarOpen: true,
    sidebarView: "files",
  }));
  requestExplorerFocus(path);
  schedulePersist();
}

/** Outside files whose grant is being requested and whose tab is not open yet. */
export const pendingOutsidePaths = new Set<string>();

let retainedKey: string | null = null;

/**
 * Tell the backend which outside files still have a tab; it revokes and
 * forgets every other outside grant. Called on each session persist; skips
 * the IPC call while the set is unchanged.
 */
export function syncOutsideGrants(state: Pick<AppState, "tabs">): void {
  const paths = new Set(pendingOutsidePaths);
  for (const tab of state.tabs) {
    if (tab.outside && tab.target.kind === "file") paths.add(tab.target.path);
  }
  const list = Array.from(paths).sort();
  const key = list.join("\u0000");
  if (key === retainedKey) return;
  retainedKey = key;
  void api.outsideRetain(list).catch(() => {
    retainedKey = null;
  });
}

async function runPlan(get: StoreGet, set: StoreSet, plan: DropPlan): Promise<void> {
  switch (plan.action) {
    case "add-workspace":
      await get().addWorkspace(plan.path);
      return;
    case "switch-workspace":
      get().selectWorkspace(plan.workspaceId);
      return;
    case "reveal-folder":
      get().selectWorkspace(plan.workspaceId);
      revealInTree(get, set, plan.workspaceId, plan.path, true);
      return;
    case "open-file":
      get().selectWorkspace(plan.workspaceId);
      get().openFile(plan.path, { workspaceId: plan.workspaceId, preview: false });
      revealInTree(get, set, plan.workspaceId, plan.path, false);
      return;
    case "open-outside":
      // Read-only grant of the file's folder so relative Markdown images load.
      // Pending until its tab exists, so a persist in between keeps the grant.
      pendingOutsidePaths.add(plan.path);
      try {
        await api.grantReadDir(plan.path).catch(() => false);
        get().openFile(plan.path, { workspaceId: plan.workspaceId, preview: false, external: true, outside: true });
      } finally {
        pendingOutsidePaths.delete(plan.path);
      }
      return;
    case "open-standalone":
      await get().openStandaloneFile(plan.path);
      return;
  }
}

/**
 * Open entries dropped from Finder on the preview area, one by one (see
 * `planDrop` for the rules). The last file dropped ends up as the active tab.
 */
export async function openDroppedEntries(get: StoreGet, set: StoreSet, entries: DroppedEntry[]): Promise<void> {
  let lastFile: DropPlan | null = null;
  for (const entry of entries) {
    const state = get();
    const plan = planDrop(entry, state.workspaces, state.welcomeOpen ? null : state.activeWorkspaceId);
    await runPlan(get, set, plan);
    if (entry.kind === "file") lastFile = plan;
  }
  if (lastFile && entries.length > 1 && lastFile.action !== "open-standalone") {
    const state = get();
    const tab = state.tabs.find((item) => item.target.kind === "file" && item.target.path === lastFile.path);
    if (tab) {
      get().selectWorkspace(tab.workspaceId);
      get().openFile(lastFile.path, { workspaceId: tab.workspaceId });
    }
  } else if (lastFile && entries.length > 1) {
    await get().openStandaloneFile(lastFile.path);
  }
}
