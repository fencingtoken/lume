import type { StateCreator } from "zustand";
import type { PaneFocus } from "@/types";
import type { AppState } from "@/store/appState";
import { schedulePersist } from "@/store/persistence";
import { clampSplitRatio, persistSplitRatio, readSplitRatio } from "@/store/splitRatio";
import { focusedTabIdOf, splitTabOf } from "@/store/tabHelpers";

export interface LayoutSlice {
  /**
   * Tab rendered in the secondary split pane. It is always a different tab
   * from `activeTabId` and always belongs to the active workspace; the store
   * normalises it after every mutation (see the subscription at the bottom).
   * Runtime-only: the split itself is not restored across launches.
   */
  secondaryTabId: string | null;
  /** Pane that owns the focused context (outline, save-from-menu). */
  focusedPane: PaneFocus;
  /**
   * Width share of the secondary pane, 0.25–0.75. Persisted in localStorage
   * (not in the session blob) so the divider keeps its place across launches.
   */
  splitRatio: number;
  /**
   * Show `tabId` in the secondary pane. Rejects unknown tabs and the active
   * tab itself (both panes never show the same file); with no active tab it
   * simply activates the target instead.
   */
  openInSplit: (tabId: string) => void;
  /**
   * Command-palette form of open-to-side: with no split yet, the active tab
   * moves to the secondary pane and its left neighbour becomes primary; when a
   * split is already open the two panes swap.
   */
  openActiveInSplit: () => void;
  /** Close the secondary pane; the tab itself stays open in the tab bar. */
  closeSplit: () => void;
  /** Swap the primary and secondary tabs without closing either. */
  swapPanes: () => void;
  /** Move the focused-pane marker (outline and save commands follow it). */
  setFocusedPane: (pane: PaneFocus) => void;
  /** Clamp to 25–75% and persist the divider position in localStorage. */
  setSplitRatio: (ratio: number) => void;
  /** Save the focused pane's tab, used by the palette / native menu. */
  requestSaveFocused: () => void;
}

export const createLayoutSlice: StateCreator<AppState, [], [], LayoutSlice> = (set, get) => ({
  secondaryTabId: null,
  focusedPane: "primary",
  splitRatio: readSplitRatio(),

  openInSplit(tabId) {
    const state = get();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    // Nothing is open in the primary pane yet: just activate the tab.
    if (!state.activeTabId) {
      get().activateTab(tabId);
      return;
    }
    // Both panes never show the same tab.
    if (tabId === state.activeTabId) return;
    // Only tabs of the visible workspace can occupy the visible split.
    if (tab.workspaceId !== state.activeWorkspaceId) return;
    if (state.secondaryTabId === tabId) {
      if (state.focusedPane !== "secondary") set({ focusedPane: "secondary" });
      return;
    }
    set({ secondaryTabId: tabId, focusedPane: "secondary" });
  },

  openActiveInSplit() {
    const state = get();
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (!active) return;
    if (state.secondaryTabId) {
      // A split already exists: swapping is the same intent. Focus follows the
      // active tab into the secondary pane.
      get().swapPanes();
      if (get().focusedPane !== "secondary") set({ focusedPane: "secondary" });
      return;
    }
    const siblings = state.tabs.filter((tab) => tab.workspaceId === active.workspaceId);
    if (siblings.length < 2) return;
    const index = siblings.findIndex((tab) => tab.id === active.id);
    // VS Code opens the left neighbour as the new primary; fall back to the right.
    const neighbour = siblings[index - 1] ?? siblings[index + 1];
    if (!neighbour) return;
    set({
      activeTabId: neighbour.id,
      secondaryTabId: active.id,
      focusedPane: "secondary",
      activeTabByWorkspace: {
        ...state.activeTabByWorkspace,
        [active.workspaceId]: neighbour.id,
      },
    });
    schedulePersist();
  },

  closeSplit() {
    if (!get().secondaryTabId) return;
    set({ secondaryTabId: null, focusedPane: "primary" });
  },

  swapPanes() {
    const state = get();
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    const secondary = splitTabOf(state);
    if (!active || !secondary) return;
    set({
      activeTabId: secondary.id,
      secondaryTabId: active.id,
      activeTabByWorkspace: {
        ...state.activeTabByWorkspace,
        [active.workspaceId]: secondary.id,
      },
    });
    schedulePersist();
  },

  setFocusedPane(pane) {
    if (pane === "secondary" && !splitTabOf(get())) return;
    if (get().focusedPane === pane) return;
    set({ focusedPane: pane });
  },

  setSplitRatio(ratio) {
    const next = clampSplitRatio(ratio);
    persistSplitRatio(next);
    if (get().splitRatio === next) return;
    set({ splitRatio: next });
  },

  requestSaveFocused() {
    const state = get();
    const id = focusedTabIdOf(state);
    if (id) state.requestSave(id);
  },
});
