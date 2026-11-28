import { useStore } from "zustand";
import { api } from "@/lib/ipc";
import { prefetchFile } from "@/lib/filePrefetch";
import { isTauri } from "@/lib/platform";
import { focusedTabIdOf, useAppStore } from "@/store/appStore";
import {
  NAV_HISTORY_LIMIT,
  navigationHistory,
  type NavDirection,
  type NavLocation,
} from "@/store/navigationHistory";

/**
 * Go Back / Go Forward across code viewers. The stacks live in
 * @/store/navigationHistory; this module knows how to read the cursor of the
 * focused viewer and how to reopen a recorded place.
 */

export interface CodeNavigator {
  /** Cursor of the mounted editor (1-based line and code point column). */
  location: () => { line: number; column: number } | null;
  /** Reveal a place inside the already open document. */
  reveal: (line: number, column?: number) => void;
}

const navigators = new Map<string, CodeNavigator>();

/** Registered by each mounted code viewer; returns the unregister callback. */
export function registerCodeNavigator(tabId: string, navigator: CodeNavigator): () => void {
  navigators.set(tabId, navigator);
  return () => {
    if (navigators.get(tabId) === navigator) navigators.delete(tabId);
  };
}

/** Cursor of a mounted code viewer (1-based line and column), or null. */
export function codeCursorOf(tabId: string): { line: number; column: number } | null {
  return navigators.get(tabId)?.location() ?? null;
}

/** Remember where a jump starts. Called right before the jump happens. */
export function recordJumpOrigin(origin: NavLocation): void {
  navigationHistory.getState().record(origin);
}

function focusedLocation(): NavLocation | null {
  const state = useAppStore.getState();
  const tabId = focusedTabIdOf(state);
  const tab = tabId ? state.tabs.find((item) => item.id === tabId) : undefined;
  if (!tab || tab.target.kind !== "file") return null;
  const cursor = navigators.get(tab.id)?.location() ?? null;
  return {
    workspaceId: tab.workspaceId,
    path: tab.target.path,
    line: cursor?.line,
    column: cursor?.column,
    external: tab.external || undefined,
  };
}

async function openLocation(target: NavLocation): Promise<boolean> {
  const state = useAppStore.getState();
  if (!state.workspaces.some((workspace) => workspace.id === target.workspaceId)) return false;
  const focusedId = focusedTabIdOf(state);
  const open = state.tabs.find((tab) => tab.target.kind === "file" && tab.target.path === target.path);
  // Same document in the focused pane: move inside it without touching tabs,
  // so a split pane keeps its layout.
  if (open && open.id === focusedId && target.line !== undefined) {
    const navigator = navigators.get(open.id);
    if (navigator) {
      navigator.reveal(target.line, target.column);
      return true;
    }
  }
  if (!open) {
    try {
      // Dependency sources sit outside the workspace scope until granted.
      if (target.external && isTauri) await api.grantRead(target.path);
      // Reading first both validates the entry and lets the viewer render
      // without a blank frame.
      await prefetchFile(target.path);
    } catch {
      return false;
    }
  }
  useAppStore.getState().openFile(target.path, {
    line: target.line,
    column: target.column,
    workspaceId: target.workspaceId,
    external: target.external || undefined,
  });
  return true;
}

// The place a running step is heading to. A second key press during the async
// open must continue from there, not from the stale cursor.
let pending: NavLocation | null = null;

async function navigate(direction: NavDirection): Promise<void> {
  const workspaceId = useAppStore.getState().activeWorkspaceId;
  if (!workspaceId) return;
  const current = pending ?? focusedLocation();
  for (let attempt = 0; attempt < NAV_HISTORY_LIMIT; attempt += 1) {
    const target = navigationHistory.getState().step(workspaceId, direction, current);
    if (!target) return;
    pending = target;
    try {
      if (await openLocation(target)) return;
    } finally {
      if (pending === target) pending = null;
    }
    // Deleted file or closed workspace: forget it and try the next entry.
    navigationHistory.getState().dropPath(target.workspaceId, target.path);
  }
}

export function goBack(): void {
  void navigate("back");
}

export function goForward(): void {
  void navigate("forward");
}

/**
 * Whether Go Back / Go Forward have somewhere to go in this workspace, for the
 * title bar buttons. Counts recorded places only; a step that lands on the
 * current line is skipped at run time (stepNavigation), so this can say "yes"
 * once more than the step finds, never "no" when a place exists.
 */
export function useNavAvailability(workspaceId: string | null): { back: boolean; forward: boolean } {
  const back = useStore(navigationHistory, (state) =>
    workspaceId ? (state.stacks[workspaceId]?.back.length ?? 0) > 0 : false,
  );
  const forward = useStore(navigationHistory, (state) =>
    workspaceId ? (state.stacks[workspaceId]?.forward.length ?? 0) > 0 : false,
  );
  return { back, forward };
}

/**
 * Mouse back / forward buttons (3 / 4) anywhere in the window, as in VS Code
 * and browsers. One window-level listener replaces per-viewer handlers, so a
 * press is handled once whatever surface is under the pointer. mouseup runs
 * the step; auxclick (fired right after for the same press) and mousedown are
 * only cancelled so the WebView's own history navigation never runs.
 */
export function installMouseNavigation(target: Window = window): () => void {
  const isNavButton = (event: MouseEvent) => event.button === 3 || event.button === 4;
  const swallow = (event: MouseEvent) => {
    if (isNavButton(event)) event.preventDefault();
  };
  const onMouseUp = (event: MouseEvent) => {
    if (!isNavButton(event)) return;
    event.preventDefault();
    if (event.button === 3) goBack();
    else goForward();
  };
  target.addEventListener("mousedown", swallow, true);
  target.addEventListener("mouseup", onMouseUp, true);
  target.addEventListener("auxclick", swallow, true);
  return () => {
    target.removeEventListener("mousedown", swallow, true);
    target.removeEventListener("mouseup", onMouseUp, true);
    target.removeEventListener("auxclick", swallow, true);
  };
}
