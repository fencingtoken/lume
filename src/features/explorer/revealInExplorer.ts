import { useEffect } from "react";
import { requestExplorerFocus } from "@/lib/explorerFocus";
import { dirName } from "@/lib/path";
import { useAppStore } from "@/store/appStore";
import { expandChain } from "@/store/dropOpen";
import { schedulePersist } from "@/store/persistence";
import { isSameOrInside, rootsOf } from "@/store/workspaceRoots";

/** The active tab's file when it lives inside a root of the active workspace. */
function activeTreeFile(state: ReturnType<typeof useAppStore.getState>): string | null {
  const tab = state.tabs.find((item) => item.id === state.activeTabId);
  if (!tab || tab.target.kind !== "file" || tab.outside) return null;
  const workspace = state.workspaces.find((item) => item.id === tab.workspaceId);
  if (!workspace || workspace.id !== state.activeWorkspaceId) return null;
  const path = tab.target.path;
  return rootsOf(workspace).some((root) => isSameOrInside(path, root.path) && path !== root.path) ? path : null;
}

/**
 * Show `path` in the file tree: expand the folders above it, then move the
 * tree cursor to its row and scroll it into view once the row is listed (the
 * tree consumes the request, see lib/explorerFocus.ts). `explicit` is the
 * "Reveal in File Tree" command: it also opens the Files view and paints the
 * keyboard ring; following the active file does neither.
 */
export function revealInExplorer(path: string, { explicit }: { explicit: boolean }): void {
  const state = useAppStore.getState();
  const workspace = state.workspaces.find((item) => item.id === state.activeWorkspaceId);
  if (!workspace) return;
  const expanded = expandChain(state.expanded, workspace, dirName(path));
  const changed = expanded !== state.expanded;
  if (changed || explicit) {
    useAppStore.setState(
      explicit ? { expanded, sidebarOpen: true, sidebarView: "files" } : { expanded },
    );
  }
  requestExplorerFocus(path, { keyboard: explicit });
  if (changed) schedulePersist();
}

/** Command palette / tab menu: reveal the active file. False when it has no tree row. */
export function revealActiveInExplorer(): boolean {
  const path = activeTreeFile(useAppStore.getState());
  if (!path) return false;
  revealInExplorer(path, { explicit: true });
  return true;
}

/** Whether `tabId` is a file tab that has a row in the active workspace's tree. */
export function canRevealTab(tabId: string): boolean {
  const state = useAppStore.getState();
  return activeTreeFile({ ...state, activeTabId: tabId }) !== null;
}

/**
 * VS Code's explorer.autoReveal (settings.explorerAutoReveal, on by default):
 * whenever another file becomes active (quick open, search, a tab switch, Go
 * to Definition) its folders open and its row scrolls into view. Only a change
 * of the active file triggers it; switching the setting on does not jump the
 * tree, and the explicit command works either way.
 */
export function useFollowActiveFile(): void {
  const path = useAppStore(activeTreeFile);
  useEffect(() => {
    if (!path || !useAppStore.getState().settings.explorerAutoReveal) return;
    revealInExplorer(path, { explicit: false });
  }, [path]);
}
