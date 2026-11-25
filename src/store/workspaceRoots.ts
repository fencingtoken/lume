import type { FileNode, Workspace, WorkspaceKind, WorkspaceRoot } from "@/types";
import { api } from "@/lib/ipc";
import { baseName, dirName, normalizeSlashes, relativePath } from "@/lib/path";
import type { AppState } from "@/store/appState";
import type { GitWriteOptions, StoreSet } from "@/store/types";

/**
 * The folder roots of a workspace. Folder workspaces have exactly one root
 * (themselves); multi-root groups have the list parsed from their spec. Sessions
 * persisted before multi-root existed have no `roots` and are derived here.
 * Standalone file workspaces own no tree root: they are handled separately
 * because only their `entryFile` belongs to them.
 */
export function rootsOf(workspace: Workspace): WorkspaceRoot[] {
  if (workspace.kind === "file") return [];
  if (Array.isArray(workspace.roots) && workspace.roots.length > 0) return workspace.roots;
  return [
    {
      id: workspace.id || workspace.path,
      path: workspace.path,
      name: workspace.name,
      isGit: workspace.isGit,
      gitBranch: workspace.gitBranch ?? null,
      gitRoot: workspace.gitRoot ?? null,
      available: workspace.available !== false,
    },
  ];
}

/** True for a `.code-workspace` group (even when it currently has one usable root). */
export function isWorkspaceGroup(workspace: Workspace | null | undefined): boolean {
  return workspace?.kind === "workspace";
}

/** Expansion state is stored per workspace, and per root for multi-root groups. */
export function expandedStateKey(workspaceId: string, rootId?: string | null): string {
  return rootId ? workspaceId + "\u0000" + rootId : workspaceId;
}

function rootForPath(workspace: Workspace, path: string): WorkspaceRoot | null {
  let best: WorkspaceRoot | null = null;
  for (const root of rootsOf(workspace)) {
    if (path === root.path || path.startsWith(root.path + "/")) {
      if (!best || root.path.length > best.path.length) best = root;
    }
  }
  return best;
}

/** Root that owns `path`; falls back to the workspace path for standalone files. */
export function rootPathForFile(workspace: Workspace, path: string): string {
  return rootForPath(workspace, path)?.path ?? workspace.path;
}

/** Workspace + root a git write action should target. */
export function gitWriteTarget(
  state: Pick<AppState, "activeWorkspaceId" | "workspaces">,
  options?: GitWriteOptions,
): { workspace: Workspace; rootPath: string } | null {
  const workspaceId = options?.workspaceId ?? state.activeWorkspaceId;
  const workspace = state.workspaces.find((item) => item.id === workspaceId);
  if (!workspace) return null;
  const roots = rootsOf(workspace).filter((root) => root.available !== false);
  const rootPath =
    options?.rootPath ?? roots.find((root) => root.isGit)?.path ?? workspace.path;
  return { workspace, rootPath };
}

export interface PathOwner {
  workspace: Workspace;
  rootPath: string;
  relPath: string;
}

export function pathOwnerIn(workspace: Workspace, path: string): PathOwner | null {
  if (workspace.kind === "file") {
    if (workspace.entryFile !== path) return null;
    return { workspace, rootPath: workspace.path, relPath: baseName(path) };
  }
  const root = rootForPath(workspace, path);
  if (!root) return null;
  return { workspace, rootPath: root.path, relPath: relativePath(root.path, path) };
}

/**
 * Resolve which workspace (and which root inside it) owns a file path. Prefers
 * the requested workspace, then the deepest matching root, so a nested folder
 * workspace wins over an enclosing multi-root workspace.
 */
export function resolvePathOwner(
  workspaces: Workspace[],
  path: string,
  preferredId?: string | null,
): PathOwner | null {
  if (preferredId) {
    const preferred = workspaces.find((workspace) => workspace.id === preferredId);
    if (preferred) {
      const owner = pathOwnerIn(preferred, path);
      if (owner) return owner;
    }
  }
  let best: PathOwner | null = null;
  for (const workspace of workspaces) {
    const owner = pathOwnerIn(workspace, path);
    if (!owner) continue;
    if (!best || owner.rootPath.length > best.rootPath.length) best = owner;
  }
  return best;
}

export function rootFromInfo(
  info: Pick<Workspace, "id" | "path" | "name" | "isGit" | "gitBranch" | "gitRoot">,
  nameOverride?: string,
): WorkspaceRoot {
  return {
    id: info.id || info.path,
    path: info.path,
    name: nameOverride?.trim() || info.name,
    isGit: info.isGit,
    gitBranch: info.gitBranch ?? null,
    gitRoot: info.gitRoot ?? null,
    available: true,
  };
}

const README_NAMES = ["README.md", "readme.md", "Readme.md", "README.markdown"];

const DOCS_README_NAMES = ["README.md", "readme.md"];

/**
 * README to show for a newly opened folder: one at the root, else in docs/.
 * Listing one or two folders stays cheap on a huge tree, where the capped file
 * index this used to walk could also end before reaching the root README.
 */
export async function findReadme(root: string, ignore: string[]): Promise<string | null> {
  const fileNames = (nodes: FileNode[]) =>
    new Set(nodes.filter((node) => node.kind !== "dir").map((node) => node.name));
  const top = await api.listDir(root, "", ignore, false);
  const topNames = fileNames(top);
  const atRoot = README_NAMES.find((name) => topNames.has(name));
  if (atRoot) return atRoot;
  if (!top.some((node) => node.kind === "dir" && node.name === "docs")) return null;
  const docs = fileNames(await api.listDir(root, "docs", ignore, false));
  const inDocs = DOCS_README_NAMES.find((name) => docs.has(name));
  return inDocs ? "docs/" + inDocs : null;
}

/** Paths from persisted state and native dialogs can differ only by a trailing slash. */
export function pathKey(path: string): string {
  return normalizeSlashes(path).replace(/\/+$/, "");
}

export function isStandaloneWorkspace(workspace: Workspace): boolean {
  return workspace.kind === "file" && typeof workspace.entryFile === "string" && workspace.entryFile.length > 0;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A standalone file keeps its parent folder as `path` (that is what
 * `workspace_open` registered as the read scope) and stores the file itself in
 * `entryFile`. The id is derived from the canonical file path so reopening the
 * same file reuses the existing entry instead of growing the switcher.
 */
export function standaloneWorkspace(info: Workspace, filePath: string): Workspace {
  const parent = pathKey(info.path || dirName(filePath));
  const entryFile = parent + "/" + baseName(filePath);
  const now = Date.now();
  return {
    id: "file:" + entryFile,
    name: baseName(filePath) || info.name,
    path: parent,
    isGit: false,
    gitBranch: null,
    gitRoot: null,
    addedAt: now,
    lastOpenedAt: now,
    ignore: [],
    available: true,
    kind: "file",
    entryFile,
  };
}

export function makeFolderWorkspace(info: Workspace): Workspace {
  const now = Date.now();
  const workspace: Workspace = {
    ...info,
    kind: "folder" as WorkspaceKind,
    entryFile: undefined,
    addedAt: now,
    lastOpenedAt: now,
    ignore: [],
  };
  return { ...workspace, roots: [rootFromInfo(workspace, info.name)] };
}

/** True when `path` is `base` or one of its descendants. */
export function isSameOrInside(path: string, base: string): boolean {
  return path === base || path.startsWith(base + "/");
}

export function joinChildPath(parent: string, name: string): string {
  return parent.replace(/\/+$/, "") + "/" + name;
}

function expansionKeyFor(workspace: Workspace, rootId: string): string {
  return expandedStateKey(workspace.id, workspace.kind === "workspace" ? rootId : undefined);
}

/** Add `absPath` to the expansion state of its workspace root (never the root row). */
export function expandPathIn(
  expanded: Record<string, string[]>,
  workspace: Workspace,
  absPath: string,
): Record<string, string[]> {
  for (const root of rootsOf(workspace)) {
    if (!isSameOrInside(absPath, root.path)) continue;
    const rel = relativePath(root.path, absPath);
    if (!rel) return expanded;
    const key = expansionKeyFor(workspace, root.id);
    const current = expanded[key] ?? [];
    if (current.includes(rel)) return expanded;
    return { ...expanded, [key]: [...current, rel] };
  }
  return expanded;
}

/** Rewrite expanded folder paths after a rename/move of `oldPath` → `newPath`. */
export function remapExpandedPaths(
  expanded: Record<string, string[]>,
  workspaces: Workspace[],
  oldPath: string,
  newPath: string,
): Record<string, string[]> {
  let next: Record<string, string[]> | null = null;
  for (const workspace of workspaces) {
    for (const root of rootsOf(workspace)) {
      if (!isSameOrInside(oldPath, root.path) || !isSameOrInside(newPath, root.path)) continue;
      const oldRel = relativePath(root.path, oldPath);
      if (!oldRel) continue;
      const newRel = relativePath(root.path, newPath);
      const key = expansionKeyFor(workspace, root.id);
      const paths = (next ?? expanded)[key];
      if (!paths || paths.length === 0) continue;
      let changed = false;
      const remapped = paths.map((entry) => {
        if (!isSameOrInside(entry, oldRel)) return entry;
        changed = true;
        return newRel + entry.slice(oldRel.length);
      });
      if (!changed) continue;
      if (!next) next = { ...expanded };
      next[key] = Array.from(new Set(remapped)).sort();
    }
  }
  return next ?? expanded;
}

/** Drop expanded folder paths below a deleted folder. */
export function pruneExpandedPaths(
  expanded: Record<string, string[]>,
  workspaces: Workspace[],
  deletedPath: string,
): Record<string, string[]> {
  let next: Record<string, string[]> | null = null;
  for (const workspace of workspaces) {
    for (const root of rootsOf(workspace)) {
      if (!isSameOrInside(deletedPath, root.path)) continue;
      const rel = relativePath(root.path, deletedPath);
      if (!rel) continue;
      const key = expansionKeyFor(workspace, root.id);
      const paths = (next ?? expanded)[key];
      if (!paths) continue;
      const filtered = paths.filter((entry) => !isSameOrInside(entry, rel));
      if (filtered.length === paths.length) continue;
      if (!next) next = { ...expanded };
      next[key] = filtered;
    }
  }
  return next ?? expanded;
}

/**
 * Reload trees, search and diffs after a git write. refreshWorkspace() would
 * also start a second status pass right after the one the write just awaited.
 */
export function bumpRefreshToken(set: StoreSet): void {
  set((state) => ({ refreshToken: state.refreshToken + 1 }));
}

export function bumpWorkspaceRevision(
  state: Pick<AppState, "fsRevision" | "refreshToken">,
  workspaceId: string,
): { fsRevision: Record<string, number>; refreshToken: number } {
  return {
    fsRevision: { ...state.fsRevision, [workspaceId]: (state.fsRevision[workspaceId] ?? 0) + 1 },
    refreshToken: state.refreshToken + 1,
  };
}
