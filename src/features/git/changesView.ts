import { useCallback, useSyncExternalStore } from "react";

/**
 * Layout of the Git changes lists: folder tree or flat list.
 *
 * The Changes pane always persisted this to localStorage and the commit view
 * reuses that same preference, so switching in either place immediately updates
 * the other and no migration of saved state is needed. Kept as a tiny external
 * store (instead of component state) because the sidebar and a commit tab are
 * mounted at the same time and must not drift apart.
 */
export type ChangesView = "tree" | "flat";

/** Same key the Git panel has always used; old sessions keep their choice. */
const CHANGES_VIEW_KEY = "lume.git.changesView";

function readStored(): ChangesView {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(CHANGES_VIEW_KEY) === "flat"
      ? "flat"
      : "tree";
  } catch {
    return "tree";
  }
}

let current: ChangesView | null = null;
const listeners = new Set<() => void>();

function ensure(): ChangesView {
  if (current === null) current = readStored();
  return current;
}

export function getChangesView(): ChangesView {
  return ensure();
}

export function setChangesView(next: ChangesView): void {
  if (ensure() === next) return;
  current = next;
  try {
    localStorage.setItem(CHANGES_VIEW_KEY, next);
  } catch {
    // Persisting the layout preference is best effort.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `[view, setView]` shared by the Git panel and the commit view. */
export function useChangesView(): [ChangesView, (next: ChangesView) => void] {
  const view = useSyncExternalStore(subscribe, ensure, (): ChangesView => "tree");
  const set = useCallback((next: ChangesView) => setChangesView(next), []);
  return [view, set];
}
