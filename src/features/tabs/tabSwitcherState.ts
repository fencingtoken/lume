import { create } from "zustand";
import { splitTabOf, useAppStore } from "@/store/appStore";
import { mruOrder } from "@/store/tabHistory";

/**
 * ⌃Tab / ⌃⇧Tab tab switching in most-recently-used order (VS Code
 * `workbench.action.quickOpenNavigateNextInEditorPicker`). While ⌃ is held
 * the switcher lists the tabs; releasing ⌃ (or Enter, or a click) activates
 * the highlighted one, Escape keeps the current tab.
 */
interface TabSwitcherState {
  open: boolean;
  /** Tab ids in most-recently-used order; [0] is the current tab. */
  order: string[];
  index: number;
}

export const useTabSwitcher = create<TabSwitcherState>()(() => ({ open: false, order: [], index: 0 }));

/** Tabs ⌃Tab cycles through: the visible workspace, minus the split pane's tab. */
export function switcherOrder(): string[] {
  const state = useAppStore.getState();
  const split = splitTabOf(state);
  const tabs = state.tabs.filter((tab) => tab.workspaceId === state.activeWorkspaceId && tab.id !== split?.id);
  const ordered = mruOrder(tabs, state.tabMru).map((tab) => tab.id);
  // The current tab leads even when focus sits in the other pane.
  const active = state.activeTabId;
  return active && ordered.includes(active) ? [active, ...ordered.filter((id) => id !== active)] : ordered;
}

/** One ⌃Tab (+1) or ⌃⇧Tab (-1) press. */
export function stepTabSwitcher(direction: 1 | -1): void {
  const current = useTabSwitcher.getState();
  if (current.open) {
    const length = current.order.length;
    useTabSwitcher.setState({ index: (current.index + direction + length) % length });
    return;
  }
  const order = switcherOrder();
  if (order.length < 2) return;
  useTabSwitcher.setState({ open: true, order, index: direction > 0 ? 1 : order.length - 1 });
}

export function commitTabSwitcher(index?: number): void {
  const current = useTabSwitcher.getState();
  if (!current.open) return;
  const id = current.order[index ?? current.index];
  useTabSwitcher.setState({ open: false, order: [], index: 0 });
  if (id) useAppStore.getState().activateTab(id);
}

export function cancelTabSwitcher(): void {
  if (useTabSwitcher.getState().open) useTabSwitcher.setState({ open: false, order: [], index: 0 });
}
