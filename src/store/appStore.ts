import { create } from "zustand";
import type { AppState } from "@/store/appState";
import { bindAppStore } from "@/store/storeAccess";
import { normalizeSplitPatch } from "@/store/tabHelpers";
import { createSessionSlice } from "@/store/slices/session";
import { createWorkspaceSlice } from "@/store/slices/workspace";
import { createWorkspaceGroupSlice } from "@/store/slices/workspaceGroup";
import { createTabsSlice } from "@/store/slices/tabs";
import { createEditorSlice } from "@/store/slices/editor";
import { createLayoutSlice } from "@/store/slices/layout";
import { createPanelsSlice } from "@/store/slices/panels";
import { createSettingsSlice } from "@/store/slices/settings";
import { createGitSlice } from "@/store/slices/git";
import { createReviewSlice, installReviewWatch } from "@/store/slices/review";
import { createExplorerSlice } from "@/store/slices/explorer";
import { createFsEventsSlice } from "@/store/slices/fsEvents";

// Public surface: importers outside src/store keep using these names from here.
export type {
  FileOpOptions,
  GitWriteOptions,
  SearchRequest,
  WorkspaceCreateDraft,
  WorkspaceCreateFolder,
} from "@/store/types";
export { clipboardItemFor } from "@/store/fileOps";
export { SPLIT_RATIO_KEY, SPLIT_RATIO_MAX, SPLIT_RATIO_MIN, clampSplitRatio } from "@/store/splitRatio";
export { focusedTabIdOf, splitTabOf } from "@/store/tabHelpers";
export { expandedStateKey, isWorkspaceGroup, rootPathForFile, rootsOf } from "@/store/workspaceRoots";
export { defaultWorkspaceSavePath } from "@/store/workspaceScopes";

export const useAppStore = create<AppState>()((...a) => ({
  ...createSessionSlice(...a),
  ...createWorkspaceSlice(...a),
  ...createWorkspaceGroupSlice(...a),
  ...createTabsSlice(...a),
  ...createEditorSlice(...a),
  ...createLayoutSlice(...a),
  ...createPanelsSlice(...a),
  ...createSettingsSlice(...a),
  ...createGitSlice(...a),
  ...createReviewSlice(...a),
  ...createExplorerSlice(...a),
  ...createFsEventsSlice(...a),
}));

bindAppStore(useAppStore);
installReviewWatch(useAppStore);

/**
 * Keep the split invariant after *every* mutation instead of re-deriving it in
 * each action: closing a tab, deleting a file, closing a workspace, switching
 * workspaces and activating the secondary tab all funnel through here. The
 * extra notification is a no-op when the state is already valid.
 */
useAppStore.subscribe((state, previous) => {
  const patch = normalizeSplitPatch(state);
  if (patch) {
    useAppStore.setState(patch);
    return;
  }
  // Opening / activating a tab targets the primary pane, so focus follows it
  // there. Both-pane changes (swap, open-to-side) keep their explicit focus.
  if (
    state.focusedPane === "secondary" &&
    state.activeTabId !== previous.activeTabId &&
    state.secondaryTabId === previous.secondaryTabId
  ) {
    useAppStore.setState({ focusedPane: "primary" });
  }
});
