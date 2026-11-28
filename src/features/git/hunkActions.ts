import { useCallback, useEffect, useRef, useState } from "react";
import type { GitHunk, GitHunkOp, GitHunkSet } from "@/types";
import { api } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { useT } from "@/i18n";
import { useConfirm } from "@/ui/useConfirm";
import { gitErrorCode, gitErrorText } from "./gitErrors";

export interface WorktreeHunksOptions {
  workspaceId: string;
  /** Git root that owns the file (rootPathForFile). */
  rootPath: string;
  relPath: string;
  /** False for commit / range diffs and binary files: nothing is loaded. */
  enabled: boolean;
  /** The caller's toast (useGitCopy().show). */
  notify?: (message: string, tone: "ok" | "error") => void;
}

export interface WorktreeHunks {
  /** Unstaged then staged hunks; empty while loading, disabled or unsupported. */
  hunks: GitHunk[];
  /** Why the file has no per-hunk actions (new, deleted, binary, ...), or null. */
  unsupported: GitHunkSet["unsupported"];
  /** Id of the hunk whose action is running. */
  busyId: string | null;
  act: (hunk: GitHunk, op: GitHunkOp) => void;
}

const EMPTY: GitHunk[] = [];

/**
 * Per-hunk stage / unstage / discard for one working-tree file. Feed
 * `hunks`, `busyId` and `act` to DiffSurface (hunks / hunkBusyId /
 * onHunkAction). Discarding asks first. After an action the git status and
 * gitMetadataVersion refresh, which reloads the diff and these hunks; the
 * file tree is not re-listed. A hunk that no longer matches the file
 * (GIT_HUNK_STALE) refreshes the diff and says so.
 */
export function useWorktreeHunks({
  workspaceId,
  rootPath,
  relPath,
  enabled,
  notify,
}: WorktreeHunksOptions): WorktreeHunks {
  const t = useT();
  const confirm = useConfirm();
  const refreshGit = useAppStore((state) => state.refreshGit);
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const fsRevision = useAppStore((state) => state.fsRevision[workspaceId] ?? 0);
  const [set, setSet] = useState<{ key: string; value: GitHunkSet } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const key = rootPath + "\u0000" + relPath;
  useEffect(() => {
    if (!enabled || !rootPath || !relPath) {
      setSet(null);
      return;
    }
    let cancelled = false;
    api
      .gitWorktreeHunks(rootPath, relPath)
      .then((value) => {
        if (!cancelled) setSet({ key, value });
      })
      .catch(() => {
        // No hunk bars is a safe fallback: the whole-file actions still work.
        if (!cancelled) setSet(null);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, rootPath, relPath, key, gitMetadataVersion, refreshToken, fsRevision]);

  const act = useCallback(
    (hunk: GitHunk, op: GitHunkOp) => {
      if (busyRef.current) return;
      void (async () => {
        if (op === "discard") {
          const ok = await confirm(t("git.hunk.discardTitle") + "\n\n" + t("git.hunk.discardBody"));
          if (!ok) return;
        }
        busyRef.current = true;
        setBusyId(hunk.id);
        try {
          await api.gitApplyHunk(rootPath, relPath, hunk, op);
        } catch (reason: unknown) {
          const stale = gitErrorCode(reason) === "GIT_HUNK_STALE";
          notifyRef.current?.(stale ? t("git.hunk.stale") : gitErrorText(reason, t), "error");
        } finally {
          // Success or a stale hunk: the status list, the diff and the hunks
          // all re-read (index / worktree moved, or the shown diff is old).
          await refreshGit(workspaceId).catch(() => undefined);
          useAppStore.setState((state) => ({ gitMetadataVersion: state.gitMetadataVersion + 1 }));
          busyRef.current = false;
          setBusyId(null);
        }
      })();
    },
    [confirm, refreshGit, relPath, rootPath, t, workspaceId],
  );

  const current = enabled && set?.key === key ? set.value : null;
  const hunks = current && !current.unsupported ? [...current.unstaged, ...current.staged] : EMPTY;
  return { hunks, unsupported: current?.unsupported ?? null, busyId, act };
}
