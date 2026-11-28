import type { Tab, Workspace, WorkspaceRoot } from "@/types";
import { api } from "@/lib/ipc";
import { baseName, dirName } from "@/lib/path";
import type { AppState } from "@/store/appState";
import { pathKey, rootsOf } from "@/store/workspaceRoots";

/**
 * Release native read scopes for roots that left a group. A path is only
 * unregistered when no other open workspace still references it (another
 * group's root, a folder workspace or the parent folder of a standalone file).
 */
export function releaseWorkspaceScopes(
  workspaces: Workspace[],
  paths: string[],
  ignoreWorkspaceId?: string,
): void {
  const closing = new Set(paths.map(pathKey).filter(Boolean));
  if (closing.size === 0) return;
  const stillUsed = new Set<string>();
  for (const workspace of workspaces) {
    const ignored = workspace.id === ignoreWorkspaceId;
    if (!ignored) {
      const key = pathKey(workspace.path);
      if (key) stillUsed.add(key);
    }
    for (const root of rootsOf(workspace)) {
      const key = pathKey(root.path);
      if (!key) continue;
      if (ignored && closing.has(key)) continue;
      stillUsed.add(key);
    }
  }
  for (const path of closing) {
    if (stillUsed.has(path)) continue;
    void api.workspaceClose(path).catch(() => undefined);
    void api.goXrefClose(path).catch(() => undefined);
    void api.tsRelease(path).catch(() => undefined);
    void api.javaRelease(path).catch(() => undefined);
  }
}

/** True when the content a tab shows lives inside `rootPath`. */
function tabLivesUnderRoot(tab: Tab, rootPath: string): boolean {
  const root = pathKey(rootPath);
  const under = (path: string | undefined): boolean => {
    if (!path) return false;
    const key = pathKey(path);
    return key === root || key.startsWith(root + "/");
  };
  if (tab.target.kind === "file" || tab.target.kind === "git-diff") return under(tab.target.path);
  if (tab.target.kind === "file-diff") {
    return under(tab.target.left.path) || under(tab.target.right.path);
  }
  // A commit tab without a remembered root cannot be attributed: keep it.
  if (tab.target.kind === "commit") return under(tab.target.rootPath);
  if (tab.target.kind === "file-rev") return under(tab.target.rootPath);
  if (tab.target.kind === "git-range") return under(tab.target.rootPath);
  return false;
}

interface RootTabCleanup {
  tabs: Tab[];
  activeTabId: string | null;
  activeTabByWorkspace: Record<string, string>;
  reading: Record<string, number>;
  closedIds: Set<string>;
}

/**
 * Close the group's tabs whose target lives under one of `rootPaths` and repair
 * the active tab / per-workspace active tab / reading positions around them.
 * Tabs from the other roots are preserved exactly (pin, preview, order, dirty).
 */
export function closeTabsUnderRoots(
  state: AppState,
  workspaceId: string,
  rootPaths: string[],
): RootTabCleanup {
  const roots = rootPaths.filter(Boolean);
  const doomed = roots.length
    ? state.tabs.filter(
        (tab) => tab.workspaceId === workspaceId && roots.some((root) => tabLivesUnderRoot(tab, root)),
      )
    : [];
  if (doomed.length === 0) {
    return {
      tabs: state.tabs,
      activeTabId: state.activeTabId,
      activeTabByWorkspace: state.activeTabByWorkspace,
      reading: state.reading,
      closedIds: new Set<string>(),
    };
  }
  const closedIds = new Set(doomed.map((tab) => tab.id));
  const tabs = state.tabs.filter((tab) => !closedIds.has(tab.id));

  const activeTabByWorkspace = { ...state.activeTabByWorkspace };
  const remembered = activeTabByWorkspace[workspaceId];
  if (remembered && closedIds.has(remembered)) {
    const remaining = tabs.filter((tab) => tab.workspaceId === workspaceId);
    if (remaining.length > 0) activeTabByWorkspace[workspaceId] = remaining[0].id;
    else delete activeTabByWorkspace[workspaceId];
  }

  let activeTabId = state.activeTabId;
  if (activeTabId && closedIds.has(activeTabId)) {
    const ownerId = state.tabs.find((tab) => tab.id === activeTabId)?.workspaceId;
    activeTabId =
      ownerId === workspaceId
        ? (activeTabByWorkspace[workspaceId] ??
          tabs.find((tab) => tab.workspaceId === workspaceId)?.id ??
          null)
        : null;
  }

  let reading = state.reading;
  for (const id of closedIds) {
    const key = "reading:" + id;
    if (!(key in state.reading)) continue;
    if (reading === state.reading) reading = { ...state.reading };
    delete reading[key];
  }

  return { tabs, activeTabId, activeTabByWorkspace, reading, closedIds };
}

/** Rebuild the group-level fields that are derived from its roots. */
/** Pick the default .code-workspace location from the selected roots. */
export function defaultWorkspaceSavePath(folders: { path: string }[], name: string): string {
  const dirs = folders.map((folder) => dirName(folder.path)).filter(Boolean);
  const first = dirs[0] ?? "/";
  let parts = first.split("/").filter(Boolean);
  for (const dir of dirs.slice(1)) {
    const other = dir.split("/").filter(Boolean);
    let keep = 0;
    while (keep < parts.length && keep < other.length && parts[keep] === other[keep]) keep += 1;
    parts = parts.slice(0, keep);
  }
  const parent = parts.length > 0 ? "/" + parts.join("/") : first;
  const base = name.trim().replace(/[\\/:*?"<>|]+/g, "-").replace(/\.code-workspace$/i, "") || "workspace";
  return parent.replace(/\/+$/, "") + "/" + base + ".code-workspace";
}

/** Workspace title: explicit spec name, else the spec basename without its extension. */
export function specDisplayName(specPath: string | undefined, explicit?: string | null): string {
  const named = explicit?.trim();
  if (named) return named;
  const file = baseName(specPath ?? "");
  return file.replace(/\.code-workspace$/i, "") || "workspace";
}

export function withRoots(workspace: Workspace, roots: WorkspaceRoot[], extra?: Partial<Workspace>): Workspace {
  const primary = roots[0];
  return {
    ...workspace,
    ...extra,
    roots,
    path: primary?.path ?? workspace.path,
    isGit: roots.some((root) => root.isGit),
    gitBranch: primary?.gitBranch ?? null,
    gitRoot: primary?.gitRoot ?? null,
    available: roots.length > 0 && roots.every((root) => root.available !== false),
    lastOpenedAt: Date.now(),
  };
}

/** Dedupe parsed spec folders by canonical path, keeping the first name. */
export function specFolders(folders: { path: string; name?: string }[]): { path: string; name: string }[] {
  const seen = new Set<string>();
  const result: { path: string; name: string }[] = [];
  for (const folder of folders) {
    const key = pathKey(folder.path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({ path: key, name: folder.name?.trim() || baseName(key) });
  }
  return result;
}
