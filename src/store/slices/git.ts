import type { StateCreator } from "zustand";
import type { GitCommitResult, GitInfo, GitStatusEntry, GitSyncResult } from "@/types";
import { api } from "@/lib/ipc";
import { stableGitInfo } from "@/store/storeHelpers";
import { refreshedRootStatuses } from "@/store/gitEntries";
import type { AppState } from "@/store/appState";
import type { GitWriteOptions } from "@/store/types";
import { bumpRefreshToken, gitWriteTarget, rootsOf } from "@/store/workspaceRoots";

const gitRequests: Record<string, number> = {};

export interface GitSlice {
  /** Primary root's git info, keyed by workspace id (branch chip, status bar). */
  gitInfo: Record<string, GitInfo | null>;
  /** Merged per-root status, keyed by workspace id (change counts, dirty dot). */
  gitStatus: Record<string, GitStatusEntry[]>;
  /** Per-root git info, keyed by root id (a root id is its canonical path). */
  rootGitInfo: Record<string, GitInfo | null>;
  /** Per-root status entries, keyed by root id. Multi-root panes read this. */
  rootGitStatus: Record<string, GitStatusEntry[]>;
  gitVersion: number;
  /** Bumped only by .git metadata changes (HEAD/index/refs), not every file event. */
  gitMetadataVersion: number;
  refreshGit: (workspaceId?: string) => Promise<void>;
  /** Stage workspace-relative paths for the active (or given) git root. */
  stageGit: (paths: string[], options?: GitWriteOptions) => Promise<void>;
  /** Move paths out of the index; worktree content is untouched. */
  unstageGit: (paths: string[], options?: GitWriteOptions) => Promise<void>;
  /** Restore tracked changes / delete confirmed untracked files, then refresh. */
  discardGit: (paths: string[], includeUntracked: boolean, options?: GitWriteOptions) => Promise<void>;
  /** Commit the staged index and refresh status + history. */
  commitGit: (message: string, options?: GitWriteOptions) => Promise<GitCommitResult>;
  /**
   * Replace HEAD with a new commit (git commit --amend). A commit that is
   * already on the remote branch is refused unless allowPublished.
   */
  amendGit: (
    message: string,
    allowPublished: boolean,
    options?: GitWriteOptions,
  ) => Promise<GitCommitResult>;
  /**
   * Fetch the upstream branch and fast-forward onto it. Refuses to move when
   * the branch diverged or the worktree has tracked changes.
   */
  syncGit: (options?: GitWriteOptions) => Promise<GitSyncResult>;
}

export const createGitSlice: StateCreator<AppState, [], [], GitSlice> = (set, get) => ({
  gitInfo: {},
  gitStatus: {},
  rootGitInfo: {},
  rootGitStatus: {},
  gitVersion: 0,
  gitMetadataVersion: 0,

  async refreshGit(workspaceId) {
    const targetId = workspaceId ?? get().activeWorkspaceId;
    if (!targetId) return;
    const workspace = get().workspaces.find((item) => item.id === targetId);
    if (!workspace) return;
    // A multi-root workspace refreshes every root; a folder refreshes its one
    // root. Results are kept per root so the Changes pane can render sections,
    // and merged per workspace for counts / the branch chip.
    const roots = rootsOf(workspace).filter((root) => root.available !== false);
    const requestId = (gitRequests[targetId] ?? 0) + 1;
    gitRequests[targetId] = requestId;
    const results = await Promise.all(
      roots.map(async (root) => {
        if (!root.isGit) return { root, info: null as GitInfo | null, status: [] as GitStatusEntry[] };
        try {
          // One command: separate git_info / git_status calls walked the
          // working tree twice per refresh.
          // No ignore patterns here: the panel lists exactly what git status
          // lists (.gitignore still applies), so tracked files under build/
          // or dist/ are never hidden.
          const snapshot = await api.gitStatusAndInfo(root.path);
          return { root, info: snapshot?.info ?? null, status: snapshot?.status ?? [] };
        } catch {
          return { root, info: null as GitInfo | null, status: [] as GitStatusEntry[] };
        }
      }),
    );
    if (gitRequests[targetId] !== requestId) return;
    const primary = results[0] ?? null;
    // A refresh follows every filesystem batch and usually reports what is
    // already shown: unchanged values keep their identity so the explorer, the
    // Changes pane and the app shell do not re-render. gitVersion still bumps.
    set((state) => {
      let rootGitInfo = state.rootGitInfo;
      let rootGitStatus = state.rootGitStatus;
      // Unchanged rows keep their objects, so the Changes pane re-renders only
      // the rows a stage / unstage actually moved (see gitEntries.ts).
      const statuses = refreshedRootStatuses(
        state.rootGitStatus,
        state.gitStatus[targetId],
        results.map((entry) => ({ id: entry.root.id, status: entry.status })),
      );
      results.forEach((entry, index) => {
        const id = entry.root.id;
        const info = stableGitInfo(state.rootGitInfo[id], entry.info);
        if (info !== state.rootGitInfo[id]) {
          if (rootGitInfo === state.rootGitInfo) rootGitInfo = { ...state.rootGitInfo };
          rootGitInfo[id] = info;
        }
        const status = statuses.byRoot[index];
        if (status !== state.rootGitStatus[id]) {
          if (rootGitStatus === state.rootGitStatus) rootGitStatus = { ...state.rootGitStatus };
          rootGitStatus[id] = status;
        }
      });
      const workspaceInfo = stableGitInfo(state.gitInfo[targetId], primary?.info ?? null);
      const workspaceStatus = statuses.merged;
      let workspacesChanged = false;
      const workspaces = state.workspaces.map((item) => {
        if (item.id !== targetId) return item;
        const updatedRoots = rootsOf(item).map((root) => {
          const result = results.find((entry) => entry.root.id === root.id);
          if (!result) return root;
          const isGit = result.root.isGit;
          const gitBranch = result.info?.branch ?? root.gitBranch ?? null;
          const gitRoot = result.info?.root ?? root.gitRoot ?? null;
          if (root.isGit === isGit && root.gitBranch === gitBranch && root.gitRoot === gitRoot) return root;
          return { ...root, isGit, gitBranch, gitRoot };
        });
        const isGit = updatedRoots.some((root) => root.isGit);
        const gitBranch = updatedRoots[0]?.gitBranch ?? null;
        const gitRoot = updatedRoots[0]?.gitRoot ?? null;
        const stored = item.roots;
        const sameRoots =
          stored !== undefined &&
          stored.length === updatedRoots.length &&
          updatedRoots.every((root, index) => root === stored[index]);
        if (sameRoots && item.isGit === isGit && item.gitBranch === gitBranch && item.gitRoot === gitRoot) {
          return item;
        }
        workspacesChanged = true;
        return { ...item, roots: updatedRoots, isGit, gitBranch, gitRoot };
      });
      return {
        rootGitInfo,
        rootGitStatus,
        gitInfo:
          workspaceInfo === state.gitInfo[targetId] ? state.gitInfo : { ...state.gitInfo, [targetId]: workspaceInfo },
        gitStatus:
          workspaceStatus === state.gitStatus[targetId]
            ? state.gitStatus
            : { ...state.gitStatus, [targetId]: workspaceStatus },
        gitVersion: state.gitVersion + 1,
        workspaces: workspacesChanged ? workspaces : state.workspaces,
      };
    });
  },

  async stageGit(paths, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitStage(target.rootPath, paths);
    await get().refreshGit(target.workspace.id);
    // Only the index / HEAD moved: tell git views (diffs, history) without
    // re-listing the file tree, search or quick open (nothing changed on disk).
    set((state) => ({ gitMetadataVersion: state.gitMetadataVersion + 1 }));
  },

  async unstageGit(paths, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitUnstage(target.rootPath, paths);
    await get().refreshGit(target.workspace.id);
    // Only the index / HEAD moved: tell git views (diffs, history) without
    // re-listing the file tree, search or quick open (nothing changed on disk).
    set((state) => ({ gitMetadataVersion: state.gitMetadataVersion + 1 }));
  },

  async discardGit(paths, includeUntracked, options) {
    const target = gitWriteTarget(get(), options);
    if (!target || paths.length === 0) return;
    await api.gitDiscard(target.rootPath, paths, includeUntracked);
    await get().refreshGit(target.workspace.id);
    bumpRefreshToken(set);
  },

  async commitGit(message, options) {
    const target = gitWriteTarget(get(), options);
    if (!target) throw new Error("No workspace is open");
    const result = await api.gitCommit(target.rootPath, message);
    await get().refreshGit(target.workspace.id);
    // Only the index / HEAD moved: tell git views (diffs, history) without
    // re-listing the file tree, search or quick open (nothing changed on disk).
    set((state) => ({ gitMetadataVersion: state.gitMetadataVersion + 1 }));
    return result;
  },

  async syncGit(options) {
    const target = gitWriteTarget(get(), options);
    if (!target) throw new Error("No workspace is open");
    const result = await api.gitSync(target.rootPath);
    await get().refreshGit(target.workspace.id);
    // A fast-forward rewrites files on disk, so the tree and open viewers have
    // to catch up as well as the git views.
    bumpRefreshToken(set);
    set((state) => ({ gitMetadataVersion: state.gitMetadataVersion + 1 }));
    return result;
  },

  async amendGit(message, allowPublished, options) {
    const target = gitWriteTarget(get(), options);
    if (!target) throw new Error("No workspace is open");
    const result = await api.gitAmend(target.rootPath, message, allowPublished);
    await get().refreshGit(target.workspace.id);
    set((state) => ({ gitMetadataVersion: state.gitMetadataVersion + 1 }));
    return result;
  },
});
