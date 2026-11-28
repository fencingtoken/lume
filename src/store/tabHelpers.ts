import type { CompareFileSelection, PaneFocus, Tab, TabTarget, Workspace } from "@/types";
import { translate } from "@/i18n";
import { isTauri } from "@/lib/platform";
import { baseName, dirName, relativePath } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { appStore } from "@/store/storeAccess";
import { isSameOrInside, rootPathForFile } from "@/store/workspaceRoots";
import { rangeTabId, rangeTitle } from "@/lib/gitRange";

export function tabIdFor(target: TabTarget): string {
  if (target.kind === "file") return "file:" + target.path;
  if (target.kind === "commit") {
    // Two roots of one workspace can both contain the same commit id, so a
    // multi-root commit tab is keyed by its root as well.
    return "commit:" + (target.rootPath ? target.rootPath + ":" : "") + target.commitId;
  }
  if (target.kind === "file-diff") {
    // Order matters: A-vs-B and B-vs-A are different sides of the same pair.
    return "file-diff:" + target.left.path + "\u0000" + target.right.path;
  }
  if (target.kind === "file-rev") return "file-rev:" + target.rev + ":" + target.rootPath + "/" + target.relPath;
  if (target.kind === "git-range") return rangeTabId(target);
  if (target.kind === "git-story") return "git-story:" + target.rootPath;
  return "diff:" + (target.commitId ?? "wt") + ":" + target.path;
}

/** The valid secondary tab, or null when no usable split exists. */
export function splitTabOf(
  state: Pick<AppState, "tabs" | "activeTabId" | "secondaryTabId" | "activeWorkspaceId">,
): Tab | null {
  const { secondaryTabId, activeTabId, tabs } = state;
  if (!secondaryTabId || secondaryTabId === activeTabId) return null;
  const tab = tabs.find((item) => item.id === secondaryTabId);
  if (!tab) return null;
  const active = activeTabId ? tabs.find((item) => item.id === activeTabId) : null;
  if (!active || active.workspaceId !== tab.workspaceId) return null;
  if (state.activeWorkspaceId !== tab.workspaceId) return null;
  return tab;
}

/**
 * Tab that owns the focused context. The primary pane is the active tab; the
 * secondary pane's tab wins while it has focus, so the outline and save
 * commands follow the pane the user last touched.
 */
export function focusedTabIdOf(
  state: Pick<AppState, "tabs" | "activeTabId" | "secondaryTabId" | "focusedPane">,
): string | null {
  if (state.focusedPane === "secondary" && state.secondaryTabId) {
    if (state.tabs.some((tab) => tab.id === state.secondaryTabId)) return state.secondaryTabId;
  }
  return state.activeTabId;
}

/**
 * Repair the split invariant after any state mutation: the secondary tab must
 * exist, differ from the active tab and belong to the active workspace. When
 * it fails, the split closes and focus returns to the primary pane. Returns
 * null when the state is already valid (the common case).
 */
export function normalizeSplitPatch(
  state: AppState,
): Pick<AppState, "secondaryTabId" | "focusedPane"> | null {
  const active = state.activeTabId
    ? state.tabs.find((tab) => tab.id === state.activeTabId)
    : null;
  const secondary = splitTabOf(state);
  const valid = Boolean(active && secondary && secondary.id !== active.id);
  const secondaryTabId = valid ? (secondary as Tab).id : null;
  const focusedPane: PaneFocus = secondaryTabId ? state.focusedPane : "primary";
  if (secondaryTabId === state.secondaryTabId && focusedPane === state.focusedPane) return null;
  return { secondaryTabId, focusedPane };
}

/** Tab label for a comparison: names only; paths live in the tooltip/subtitle. */
export function compareTitle(target: Extract<TabTarget, { kind: "file-diff" }>): string {
  return target.left.name + " ↔ " + target.right.name;
}

export function compareSubtitle(target: Extract<TabTarget, { kind: "file-diff" }>): string {
  const leftDir = dirName(target.left.relPath);
  const rightDir = dirName(target.right.relPath);
  const describe = (dir: string, name: string) => (dir && dir !== name ? dir : "");
  const parts = [describe(leftDir, target.left.relPath), describe(rightDir, target.right.relPath)].filter(
    Boolean,
  );
  return parts.length > 0 ? "Compare · " + parts.join(" ↔ ") : "Compare";
}

/** Tab label of a revision tab: "store.go @ a1b2c3d" (the name inside that revision). */
export function revisionTitle(target: Extract<TabTarget, { kind: "file-rev" }>): string {
  return baseName(target.relPath) + " @ " + target.shortRev;
}

export function buildTab(workspaceId: string, target: TabTarget, preview: boolean): Tab {
  if (target.kind === "git-story") {
    const lang = appStore().getState().settings.language;
    return {
      id: tabIdFor(target),
      workspaceId,
      target,
      title: translate(lang, "git.story.title"),
      subtitle: baseName(target.rootPath),
      preview,
      revealToken: 0,
    };
  }
  if (target.kind === "git-range") {
    return {
      id: tabIdFor(target),
      workspaceId,
      target,
      title: rangeTitle(target),
      subtitle: "Compare",
      preview,
      revealToken: 0,
    };
  }
  if (target.kind === "file-rev") {
    const dir = dirName(target.relPath);
    return {
      id: tabIdFor(target),
      workspaceId,
      target,
      title: revisionTitle(target),
      subtitle: dir === target.relPath ? "" : dir,
      preview,
      revealToken: 0,
    };
  }
  const path = target.kind === "file" ? target.path : target.kind === "git-diff" ? target.path : "";
  return {
    id: tabIdFor(target),
    workspaceId,
    target,
    title:
      target.kind === "commit"
        ? target.commitId.slice(0, 7)
        : target.kind === "file-diff"
          ? compareTitle(target)
          : baseName(path),
    subtitle:
      target.kind === "commit"
        ? "Commit"
        : target.kind === "file-diff"
          ? compareSubtitle(target)
          : target.kind === "git-diff"
            ? "Diff · " + dirName(target.relPath)
            : dirName(target.relPath) === target.relPath
              ? ""
              : dirName(target.relPath),
    preview,
    revealToken: 0,
  };
}

/**
 * Confirm discarding unsaved edits. Closing a tab (or quitting) is the only
 * moment Lume throws local work away, so it always asks first.
 */
export async function confirmDiscardTabs(tabs: Tab[]): Promise<boolean> {
  const dirty = tabs.filter((tab) => tab.dirty);
  if (dirty.length === 0) return true;
  const language = appStore().getState().settings.language;
  const message =
    dirty.length === 1
      ? translate(language, "edit.unsavedClose", { name: dirty[0].title })
      : translate(language, "edit.unsavedCloseMany", { count: dirty.length });
  // window.confirm() uses the WebView's native button labels, which stay
  // English even when the UI is Chinese. Prefer the Tauri dialog with explicit
  // localized labels; keep the browser fallback for mock/e2e.
  if (isTauri) {
    try {
      const { confirm } = await import("@tauri-apps/plugin-dialog");
      return await confirm(message, {
        title: "Lume",
        kind: "warning",
        okLabel: translate(language, "common.confirm"),
        cancelLabel: translate(language, "common.cancel"),
      });
    } catch {
      // Fall through to the browser dialog if the native plugin is unavailable.
    }
  }
  if (typeof window === "undefined" || typeof window.confirm !== "function") return true;
  return window.confirm(message);
}

/** Drop a pending compare selection that points inside one of `paths`. */
export function pruneCompareSelection(
  selection: CompareFileSelection | null,
  paths: string[],
): CompareFileSelection | null {
  if (!selection) return null;
  for (const path of paths) {
    if (path && isSameOrInside(selection.path, path)) return null;
  }
  return selection;
}

/** Follow a rename/move for the pending compare selection. */
export function remapCompareSelection(
  selection: CompareFileSelection | null,
  workspaces: Workspace[],
  fromPath: string,
  toPath: string,
): CompareFileSelection | null {
  if (!selection || !isSameOrInside(selection.path, fromPath)) return selection;
  const nextPath = toPath + selection.path.slice(fromPath.length);
  const workspace = workspaces.find((item) => item.id === selection.workspaceId);
  return {
    ...selection,
    path: nextPath,
    relPath: workspace
      ? relativePath(rootPathForFile(workspace, nextPath), nextPath)
      : selection.relPath,
    name: baseName(nextPath),
  };
}

/** True when a tab shows (or compares) content inside `path`. */
export function tabTouchesPath(tab: Tab, path: string): boolean {
  if (tab.target.kind === "file") return isSameOrInside(tab.target.path, path);
  if (tab.target.kind === "file-diff") {
    return (
      isSameOrInside(tab.target.left.path, path) ||
      isSameOrInside(tab.target.right.path, path)
    );
  }
  // A revision tab shows history: renaming or deleting the worktree file
  // does not change it.
  if (tab.target.kind === "file-rev") return false;
  return false;
}
