import type { Workspace, WorkspaceRoot } from "@/types";
import { rootsOf } from "@/store/workspaceRoots";

/** What `workspace_open` reports for a folder it could register. */
export type OpenedFolder = Pick<Workspace, "id" | "path" | "name" | "isGit" | "gitBranch" | "gitRoot">;

export interface RecheckResult {
  workspace: Workspace;
  /** Roots (or the folder / file) that were unavailable and are readable again. */
  restored: number;
  /** Roots (or the folder / file) that still cannot be read. */
  failed: number;
}

/**
 * "Check again" for a workspace whose folder (or some roots) went missing:
 * re-register every root with `open` and mark each one by the answer. The
 * entry keeps its id, name, spec path and root names; only availability and the
 * git facts `workspace_open` reports are refreshed. Pure apart from `open`.
 */
export async function recheckWorkspace(
  workspace: Workspace,
  open: (path: string) => Promise<OpenedFolder>,
): Promise<RecheckResult> {
  if (workspace.kind === "file") {
    // A single file registers its parent folder as the read scope.
    const wasAvailable = workspace.available !== false;
    try {
      await open(workspace.path);
      return {
        workspace: { ...workspace, available: true },
        restored: wasAvailable ? 0 : 1,
        failed: 0,
      };
    } catch {
      return { workspace: { ...workspace, available: false }, restored: 0, failed: 1 };
    }
  }

  const before = rootsOf(workspace);
  let restored = 0;
  let failed = 0;
  const roots: WorkspaceRoot[] = [];
  for (const root of before) {
    try {
      const info = await open(root.path);
      if (root.available === false) restored += 1;
      roots.push({
        ...root,
        isGit: info.isGit,
        gitBranch: info.gitBranch ?? null,
        gitRoot: info.gitRoot ?? null,
        available: true,
      });
    } catch {
      failed += 1;
      roots.push({ ...root, available: false });
    }
  }
  const primary = roots[0];
  const usable = roots.length > 0 && roots.every((root) => root.available !== false);
  return {
    workspace: {
      ...workspace,
      roots,
      isGit: roots.some((root) => root.available !== false && root.isGit),
      gitBranch: primary?.available !== false ? (primary?.gitBranch ?? null) : null,
      gitRoot: primary?.available !== false ? (primary?.gitRoot ?? null) : null,
      available: usable,
    },
    restored,
    failed,
  };
}
