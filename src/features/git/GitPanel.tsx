import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CloudDownload,
  ChevronsDown,
  ChevronsUp,
  Circle,
  CircleCheck,
  FileDiff,
  FileDigit,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequestArrow,
  Hash,
  List,
  ListTree,
  MessageSquare,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  Undo2,
  UserRound,
} from "lucide-react";
import type { GitCommit, GitCommitResult, GitStatusEntry } from "@/types";
import { GIT_WORKTREE_REV } from "@/types";
import { useLanguage, useT, type TKey } from "@/i18n";
import { rootsOf, useAppStore } from "@/store/appStore";
import { api, revealPath } from "@/lib/ipc";
import { formatTime } from "@/lib/format";
import { compactHomePath } from "@/lib/path";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { TextField } from "@/ui/TextField";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { buildCommitPatch, commitAuthorTime, commitMessageText, shortCommitHash } from "./commitActions";
import { gitErrorCode, gitErrorText } from "./gitErrors";
import { AmendDialog } from "./AmendDialog";
import { useGitCopy } from "./useGitCopy";
import { ChangesSection, type GitRowAction, type GitSectionId } from "./ChangesTree";
import { useChangesView } from "./changesView";
import { cachedGitTree } from "./gitTreeReuse";
import { CommitRefs } from "./CommitRefs";
import { CommitComposer, type CommitRootOption } from "./CommitComposer";
import { DiscardDialog, type DiscardRequest } from "./DiscardDialog";
import type { GitTreeFile } from "./gitTree";
import "./git.css";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";
import { shortcut } from "@/lib/platform";

type PanelTab = "changes" | "history";

interface ContextState {
  x: number;
  y: number;
  entry: GitStatusEntry;
  /** Repository root the row belongs to (the path its relPath is relative to). */
  rootPath: string;
}

/**
 * Most rows the History pane asks for. Matches MAX_LIMIT in
 * src-tauri/src/git/history.rs; the pane grows its request in steps up to it.
 */
const HISTORY_MAX = 2000;

function nextHistoryLimit(current: number): number {
  return Math.min(HISTORY_MAX, current < 500 ? current + 100 : current + 500);
}

/** The root a status row lives in: its absolute path minus the relative part. */
function entryRootPath(entry: GitStatusEntry, fallback: string): string {
  const path = entry.path.replace(/\\/g, "/");
  const rel = entry.relPath.replace(/\\/g, "/");
  return path.endsWith("/" + rel) ? path.slice(0, path.length - rel.length - 1) : fallback;
}

interface CommitContextState {
  x: number;
  y: number;
  commit: GitCommit;
  rootPath: string;
}

function normalizeTime(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

const EMPTY_STATUS: GitStatusEntry[] = [];

/**
 * A callback with a fixed identity that always runs the latest closure. Memoized
 * sections and the composer receive these, so panel re-renders (busy flag,
 * refresh spinner, composer typing) do not re-render 300 change rows.
 */
function useStableHandler<A extends unknown[], R>(handler: (...args: A) => R): (...args: A) => R {
  const ref = useRef(handler);
  useLayoutEffect(() => {
    ref.current = handler;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

interface GroupedStatuses {
  staged: GitStatusEntry[];
  changed: GitStatusEntry[];
  untracked: GitStatusEntry[];
  conflicted: GitStatusEntry[];
  total: number;
}

// Status lists are immutable store snapshots, so the buckets can be cached by
// identity. Stable bucket arrays let ChangesSection keep its memoized tree
// instead of rebuilding every section on each keystroke in the composer.
const groupedCache = new WeakMap<GitStatusEntry[], GroupedStatuses>();

/** Bucket a status list into the four Changes sections (per root for groups). */
function groupStatuses(all: GitStatusEntry[]): GroupedStatuses {
  const cached = groupedCache.get(all);
  if (cached) return cached;
  const grouped = {
    staged: all.filter((entry) => entry.staged && entry.status !== "conflicted"),
    changed: all.filter(
      (entry) => !entry.staged && entry.status !== "untracked" && entry.status !== "conflicted",
    ),
    untracked: all.filter((entry) => !entry.staged && entry.status === "untracked"),
    conflicted: all.filter((entry) => entry.status === "conflicted"),
    total: all.length,
  };
  groupedCache.set(all, grouped);
  return grouped;
}

export function GitPanel() {
  const t = useT();
  const language = useLanguage();
  const workspace = useAppStore((state) =>
    state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  const workspaceId = workspace?.id ?? null;
  const workspacePath = workspace?.path ?? null;
  // A multi-root group shows one Changes section per root and lets History pick
  // which repository it is reading.
  const roots = useMemo(() => (workspace ? rootsOf(workspace).filter((root) => root.available !== false) : []), [workspace]);
  const isMulti = workspace?.kind === "workspace";
  const info = useAppStore((state) => (workspaceId ? state.gitInfo[workspaceId] : null));
  const entries = useAppStore((state) => (workspaceId ? state.gitStatus[workspaceId] : undefined));
  const rootGitInfo = useAppStore((state) => state.rootGitInfo);
  const rootGitStatus = useAppStore((state) => state.rootGitStatus);
  const refreshGit = useAppStore((state) => state.refreshGit);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const openDiff = useAppStore((state) => state.openDiff);
  const openFile = useAppStore((state) => state.openFile);
  const openCommit = useAppStore((state) => state.openCommit);
  const openRangeCompare = useAppStore((state) => state.openRangeCompare);
  const addWorkspaceInteractive = useAppStore((state) => state.addWorkspaceInteractive);

  const [tab, setTab] = useState<PanelTab>("changes");
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState("");
  const [history, setHistory] = useState<GitCommit[]>([]);
  const [historyRootPath, setHistoryRootPath] = useState<string | null>(null);
  const [historyLimit, setHistoryLimit] = useState(100);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);
  const [menu, setMenu] = useState<ContextState | null>(null);
  const [commitMenu, setCommitMenu] = useState<CommitContextState | null>(null);
  const [diffCopying, setDiffCopying] = useState(false);
  const { toast, show, copy } = useGitCopy();
  const requestId = useRef(0);
  // Only clear the list when the repository changes; stage/commit refreshes keep
  // the previous rows on screen until the new page arrives (no flash).
  const historyPathRef = useRef<string | null>(null);
  const stageGit = useAppStore((state) => state.stageGit);
  const unstageGit = useAppStore((state) => state.unstageGit);
  const discardGit = useAppStore((state) => state.discardGit);
  const commitGit = useAppStore((state) => state.commitGit);
  const amendGit = useAppStore((state) => state.amendGit);
  const syncGit = useAppStore((state) => state.syncGit);
  const reviewMarks = useAppStore((state) => state.reviewMarks);
  const reviewStale = useAppStore((state) => state.reviewStale);
  const toggleReviewed = useAppStore((state) => state.toggleReviewed);
  const reviewDoneToken = useAppStore((state) => state.reviewDoneToken);
  // Directory expansion survives status refreshes; the key is section + path so
  // the same folder can be open in Staged and closed in Untracked.
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [collapsedGitRoots, setCollapsedGitRoots] = useState<ReadonlySet<string>>(() => new Set());
  // Shared with the commit view; persisted by changesView.ts (localStorage).
  const [changesView, setChangesView] = useChangesView();
  const [writeBusy, setWriteBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitRootPath, setCommitRootPath] = useState<string | null>(null);
  const [discardRequest, setDiscardRequest] = useState<DiscardRequest | null>(null);
  const [discardError, setDiscardError] = useState<string | null>(null);
  // Amend: the next commit replaces HEAD. The message is prefilled from HEAD
  // the first time it is armed, so a reword does not start from a blank box.
  const [amend, setAmend] = useState(false);
  const [amendHeadMessage, setAmendHeadMessage] = useState<string | null>(null);
  const [amendConfirm, setAmendConfirm] = useState(false);
  // Fetch + fast-forward for the commit root; the button carries the behind
  // count so a stale branch is visible without opening the panel footer.
  const [syncBusy, setSyncBusy] = useState(false);
  // The single write guard: state disables the buttons, the ref closes the gap
  // between a click and the next render, so sync can never overlap a
  // commit/stage/discard (or the other way round) when both are clicked fast.
  const writeLockRef = useRef(false);
  const beginWrite = () => {
    if (writeLockRef.current) return false;
    writeLockRef.current = true;
    setWriteBusy(true);
    return true;
  };
  const endWrite = () => {
    writeLockRef.current = false;
    setWriteBusy(false);
  };
  // An amend session belongs to one repository's HEAD: arming loads that
  // HEAD's message, and switching root/workspace must drop the session instead
  // of rewriting another repository's tip with the old message.
  const amendRootRef = useRef<string | null>(null);
  const amendLoadRef = useRef(0);
  const amendActiveRef = useRef(amend);
  amendActiveRef.current = amend;
  const amendHeadMessageRef = useRef(amendHeadMessage);
  amendHeadMessageRef.current = amendHeadMessage;

  const gitRoots = useMemo(() => roots.filter((root) => root.isGit), [roots]);
  const primaryGitRoot = gitRoots[0] ?? null;
  const primaryRootInfo = primaryGitRoot ? (rootGitInfo[primaryGitRoot.id] ?? null) : null;
  const activeHistoryRoot = useMemo(
    () => roots.find((root) => root.path === historyRootPath) ?? gitRoots[0] ?? null,
    [roots, historyRootPath, gitRoots],
  );
  const historyWorkspacePath = isMulti ? (activeHistoryRoot?.path ?? null) : workspacePath;
  const historyIsRepo = isMulti ? Boolean(activeHistoryRoot?.isGit) : Boolean(workspace?.isGit);
  // History only changes when HEAD or refs move. gitVersion bumps on every
  // status refresh (each filesystem batch), which re-read the whole log; the
  // .git watcher marker plus the HEAD id (commits made in Lume, the browser
  // mock without a watcher) cover the real changes.
  const historyHead = isMulti
    ? (activeHistoryRoot ? rootGitInfo[activeHistoryRoot.id]?.head : null) ?? null
    : info?.head ?? null;

  const hasWorkspace = Boolean(workspace && workspacePath);
  const isRepo = isMulti ? gitRoots.length > 0 : Boolean(workspace?.isGit) && info !== null;
  const loadingStatus = hasWorkspace && workspace?.isGit && entries === undefined;
  const branchLabel = isMulti
    ? primaryGitRoot
      ? primaryRootInfo?.branch ?? primaryGitRoot.gitBranch ?? t("git.detached")
      : t("git.noRepo")
    : info === undefined
      ? "…"
      : info === null
        ? workspace?.isGit
          ? t("git.error")
          : t("git.noRepo")
        : info.branch || t("git.detached");


  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    setRefreshing(true);
    void refreshGit(workspaceId).finally(() => {
      if (!cancelled) setRefreshing(false);
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, refreshToken, refreshGit]);

  useEffect(() => {
    if (tab !== "history" || !historyWorkspacePath || !historyIsRepo) return;
    let cancelled = false;
    const current = requestId.current + 1;
    requestId.current = current;
    setHistoryLoading(true);
    setHistoryError(null);
    if (historyPathRef.current !== historyWorkspacePath) {
      historyPathRef.current = historyWorkspacePath;
      setHistory([]);
    }
    api
      .gitLog(historyWorkspacePath, null, historyLimit)
      .then((list) => {
        if (cancelled || requestId.current !== current) return;
        setHistory(list);
      })
      .catch((error: unknown) => {
        if (cancelled || requestId.current !== current) return;
        setHistoryError(errorMessage(error));
      })
      .finally(() => {
        if (cancelled || requestId.current !== current) return;
        setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, historyWorkspacePath, historyIsRepo, historyLimit, gitMetadataVersion, historyHead, historyNonce]);

  const grouped = useMemo(() => groupStatuses(entries ?? EMPTY_STATUS), [entries]);

  const changeEntries = entries ?? EMPTY_STATUS;
  const allStatuses = useMemo(
    () =>
      isMulti
        ? gitRoots.flatMap((root) => rootGitStatus[root.id] ?? EMPTY_STATUS)
        : changeEntries,
    [isMulti, gitRoots, rootGitStatus, changeEntries],
  );

  // Every directory key currently present in the tree, across roots and
  // sections. Used by the one-click collapse/expand action.
  const allDirKeys = useMemo(() => {
    const keys = new Set<string>();
    const sources = isMulti
      ? gitRoots.map((root) => rootGitStatus[root.id] ?? EMPTY_STATUS)
      : [changeEntries];
    for (const statuses of sources) {
      const groups = groupStatuses(statuses);
      for (const [section, entries] of [
        ["staged", groups.staged],
        ["changes", groups.changed],
        ["untracked", groups.untracked],
        ["conflicted", groups.conflicted],
      ] as const) {
        const walk = (nodes: ReturnType<typeof cachedGitTree>) => {
          for (const node of nodes) {
            if (node.kind !== "dir") continue;
            keys.add(section + ":" + node.path);
            walk(node.dirs);
          }
        };
        walk(cachedGitTree(entries));
      }
    }
    return keys;
  }, [isMulti, gitRoots, rootGitStatus, changeEntries, groupStatuses]);

  const anyDirOpen = useMemo(
    () => Array.from(allDirKeys).some((key) => expandedDirs[key] ?? true),
    [allDirKeys, expandedDirs],
  );

  const anyGitRootOpen = roots.some((root) => !collapsedGitRoots.has(root.id));
  const toggleGitRoot = (rootId: string) => {
    setCollapsedGitRoots((current) => {
      const next = new Set(current);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  };

  const toggleAllChanges = () => {
    if (isMulti) {
      // Multi-root: fold each root section (even root-level files disappear),
      // which is the only way to leave a clean root-only list.
      setCollapsedGitRoots(
        anyGitRootOpen ? new Set(roots.map((root) => root.id)) : new Set(),
      );
      return;
    }
    if (allDirKeys.size === 0) return;
    const next = { ...expandedDirs };
    for (const key of allDirKeys) next[key] = !anyDirOpen;
    setExpandedDirs(next);
  };

  const allChangesCollapsed = isMulti ? !anyGitRootOpen : !anyDirOpen;

  const commitRoots: CommitRootOption[] = useMemo(
    () =>
      gitRoots.map((root) => ({
        path: root.path,
        name: root.name,
        staged: (rootGitStatus[root.id] ?? EMPTY_STATUS).filter(
          (entry) => entry.staged && entry.status !== "conflicted",
        ).length,
      })),
    [gitRoots, rootGitStatus],
  );
  const activeCommitRoot = useMemo(() => {
    if (!isMulti) return primaryGitRoot;
    return (
      gitRoots.find((root) => root.path === commitRootPath) ??
      gitRoots.find((root) =>
        (rootGitStatus[root.id] ?? EMPTY_STATUS).some((entry) => entry.staged),
      ) ??
      primaryGitRoot
    );
  }, [isMulti, gitRoots, commitRootPath, rootGitStatus, primaryGitRoot]);
  const activeCommitStatus = activeCommitRoot
    ? isMulti
      ? rootGitStatus[activeCommitRoot.id] ?? EMPTY_STATUS
      : changeEntries
    : [];
  const stagedCount = activeCommitStatus.filter(
    (entry) => entry.staged && entry.status !== "conflicted",
  ).length;

  // The toolbar's cross-section stage-all targets the commit root and takes
  // only unstaged, non-conflicted entries from Unstaged + Untracked. Conflicts
  // are resolved explicitly, one file at a time.
  const stageAllChangesPaths = useMemo(() => {
    if (!activeCommitRoot) return [] as string[];
    return Array.from(
      new Set(
        activeCommitStatus
          .filter((entry) => !entry.staged && entry.status !== "conflicted")
          .map((entry) => entry.relPath),
      ),
    );
  }, [activeCommitRoot, activeCommitStatus]);

  const countMessage = (single: TKey, many: TKey, count: number) =>
    count === 1 ? t(single) : t(many, { n: count });

  /**
   * One git write at a time. Failures show once: in the commit box for a
   * commit (inlineError), as a toast for everything else.
   */
  const runWrite = async (
    task: () => Promise<unknown>,
    success?: string,
    inlineError = false,
  ) => {
    if (!beginWrite()) return;
    if (inlineError) setWriteError(null);
    try {
      await task();
      if (success) show(success, "ok");
    } catch (error: unknown) {
      const message = gitErrorText(error, t);
      if (inlineError) setWriteError(message);
      else show(message, "error");
    } finally {
      endWrite();
    }
  };

  const handleAction = useStableHandler((action: GitRowAction, files: GitTreeFile[], rootPath: string) => {
    const paths = Array.from(new Set(files.map((file) => file.relPath)));
    if (paths.length === 0) return;
    if (action === "discard") {
      const untrackedCount = files.filter((file) => file.entry.status === "untracked").length;
      const trackedCount = files.length - untrackedCount;
      if (trackedCount === 0 && untrackedCount === 0) return;
      setDiscardError(null);
      setDiscardRequest({
        workspaceId: workspace?.id ?? "",
        rootPath,
        paths,
        trackedCount,
        untrackedCount,
      });
      return;
    }
    const resolving = action === "stage" && files.every((file) => file.entry.status === "conflicted");
    const success = resolving
      ? countMessage("git.resolvedSuccessOne", "git.resolvedSuccess", paths.length)
      : action === "stage"
        ? countMessage("git.stageSuccessOne", "git.stageSuccess", paths.length)
        : countMessage("git.unstageSuccessOne", "git.unstageSuccess", paths.length);
    void runWrite(async () => {
      if (action === "stage") {
        await stageGit(paths, { workspaceId: workspace?.id, rootPath });
      } else {
        await unstageGit(paths, { workspaceId: workspace?.id, rootPath });
      }
    }, success);
  });

  /** Section header actions operate only on the section/root the row belongs to. */
  const stageSection = useStableHandler((sectionEntries: GitStatusEntry[], rootPath: string) => {
    const paths = sectionEntries
      .filter((entry) => !entry.staged && entry.status !== "conflicted")
      .map((entry) => entry.relPath);
    if (paths.length === 0) return;
    void runWrite(
      () => stageGit(paths, { workspaceId: workspace?.id, rootPath }),
      countMessage("git.stageAllSuccessOne", "git.stageAllSuccess", paths.length),
    );
  });

  const unstageSection = useStableHandler((sectionEntries: GitStatusEntry[], rootPath: string) => {
    const paths = sectionEntries
      .filter((entry) => entry.staged && entry.status !== "conflicted")
      .map((entry) => entry.relPath);
    if (paths.length === 0) return;
    void runWrite(
      () => unstageGit(paths, { workspaceId: workspace?.id, rootPath }),
      countMessage("git.unstageAllSuccessOne", "git.unstageAllSuccess", paths.length),
    );
  });

  /** Discard all reuses the row confirmation: one dialog, same root and counts. */
  const discardSection = useStableHandler(
    (section: GitSectionId, sectionEntries: GitStatusEntry[], rootPath: string) => {
      if (writeBusy) return;
      const paths = Array.from(
        new Set(
          sectionEntries
            .filter((entry) => !entry.staged && entry.status !== "conflicted")
            .map((entry) => entry.relPath),
        ),
      );
      if (paths.length === 0) return;
      const untracked = section === "untracked";
      setDiscardError(null);
      setDiscardRequest({
        workspaceId: workspace?.id ?? "",
        rootPath,
        paths,
        trackedCount: untracked ? 0 : sectionEntries.length,
        untrackedCount: untracked ? sectionEntries.length : 0,
      });
    },
  );

  /** Stage everything Unstaged and Untracked in the active commit root in one call. */
  const stageAllChanges = useStableHandler(() => {
    const root = activeCommitRoot;
    if (!root) return;
    const paths = Array.from(
      new Set(
        activeCommitStatus
          .filter((entry) => !entry.staged && entry.status !== "conflicted")
          .map((entry) => entry.relPath),
      ),
    );
    if (paths.length === 0) return;
    void runWrite(
      () => stageGit(paths, { workspaceId: workspace?.id, rootPath: root.path }),
      countMessage("git.stageAllSuccessOne", "git.stageAllSuccess", paths.length),
    );
  });

  /** The dialog stays open until the discard succeeds; a failure shows inside it. */
  const confirmDiscard = async () => {
    const request = discardRequest;
    if (!request || !beginWrite()) return;
    const includeUntracked = request.untrackedCount > 0;
    const success =
      includeUntracked && request.trackedCount === 0
        ? countMessage("git.deleteSuccessOne", "git.deleteSuccess", request.untrackedCount)
        : countMessage("git.discardSuccessOne", "git.discardSuccess", request.paths.length);
    setDiscardError(null);
    try {
      await discardGit(request.paths, includeUntracked, {
        workspaceId: request.workspaceId || undefined,
        rootPath: request.rootPath,
      });
      setDiscardRequest(null);
      show(success, "ok");
    } catch (error: unknown) {
      setDiscardError(gitErrorText(error, t));
    } finally {
      endWrite();
    }
  };

  const cancelDiscard = () => {
    setDiscardRequest(null);
    setDiscardError(null);
  };

  // The branch pill and footer summarise the workspace root; the sync button
  // follows the commit root, which is the repository a commit would go to.
  const syncRoot = activeCommitRoot;
  const syncInfo = syncRoot ? (isMulti ? rootGitInfo[syncRoot.id] ?? null : info) : null;
  const syncable = Boolean(syncRoot && syncInfo && syncInfo.upstream);

  /** Fetch the upstream branch and fast-forward onto it, then refresh. */
  const sync = useStableHandler(() => {
    const root = syncRoot;
    // Sync moves the branch and checks files out, so it takes the same lock as
    // every other git write instead of running beside a commit or a discard.
    if (!root || !beginWrite()) return;
    setSyncBusy(true);
    void syncGit({ workspaceId: workspace?.id, rootPath: root.path })
      .then((result) => {
        setHistoryNonce((value) => value + 1);
        if (result.updated) {
          show(t("git.syncUpdated", { short: result.shortId, upstream: result.upstream }), "ok");
        } else {
          show(t("git.syncCurrent", { upstream: result.upstream }), "ok");
        }
      })
      .catch((error: unknown) => show(gitErrorText(error, t), "error"))
      .finally(() => {
        setSyncBusy(false);
        endWrite();
      });
  });

  // Whether there is a commit to replace: for a group, the active root's HEAD.
  const amendHeadId = activeCommitRoot
    ? isMulti
      ? rootGitInfo[activeCommitRoot.id]?.head ?? null
      : info?.head ?? null
    : null;
  const amendable = Boolean(amendHeadId);

  // A different repository (or workspace) starts a fresh commit box as far as
  // amend is concerned: the loaded HEAD message and any pending confirmation
  // describe the old tip. Normal commit messages are left as typed.
  const commitRootKey = (workspace?.id ?? "") + "\u0000" + (activeCommitRoot?.path ?? "");
  const commitRootKeyRef = useRef(commitRootKey);
  useEffect(() => {
    if (commitRootKeyRef.current === commitRootKey) return;
    commitRootKeyRef.current = commitRootKey;
    amendLoadRef.current += 1;
    amendRootRef.current = null;
    setAmend(false);
    setAmendHeadMessage(null);
    setAmendConfirm(false);
    if (amendActiveRef.current || amendHeadMessageRef.current !== null) setCommitMessage("");
  }, [commitRootKey]);

  /**
   * Arming amend loads HEAD's message so the box starts from what the commit
   * says (git commit --amend does the same). Disarming clears it again when the
   * box still holds exactly that text.
   */
  const changeAmend = useStableHandler((next: boolean) => {
    if (!next) {
      amendLoadRef.current += 1;
      amendRootRef.current = null;
      setAmend(false);
      if (amendHeadMessage !== null && commitMessage.trim() === amendHeadMessage.trim()) {
        setCommitMessage("");
      }
      setAmendHeadMessage(null);
      return;
    }
    const root = activeCommitRoot;
    if (!root) return;
    amendRootRef.current = root.path;
    setAmend(true);
    if (amendHeadMessage !== null) return;
    const request = amendLoadRef.current + 1;
    amendLoadRef.current = request;
    void api
      .gitLog(root.path, null, 1)
      .then((list) => {
        // Disarmed, switched to another root, or superseded meanwhile: the
        // message belongs to a HEAD this box no longer amends.
        if (amendLoadRef.current !== request || amendRootRef.current !== root.path) return;
        const head = list[0];
        if (!head) return;
        const text = head.body ? head.summary + "\n\n" + head.body : head.summary;
        setAmendHeadMessage(text);
        setCommitMessage((current) => (current.trim() ? current : text));
      })
      .catch(() => {
        // The box stays empty and the message is typed: nothing to report.
      });
  });
  /** What both commit paths do once the write went through. */
  const finishCommit = (result: GitCommitResult, amending: boolean) => {
    amendLoadRef.current += 1;
    amendRootRef.current = null;
    setCommitMessage("");
    setAmend(false);
    setAmendHeadMessage(null);
    setHistoryNonce((value) => value + 1);
    show(t(amending ? "git.amendSuccess" : "git.commitSuccess", { short: result.shortId }), "ok");
  };

  const commit = useStableHandler(() => {
    const root = activeCommitRoot;
    const message = commitMessage.trim();
    if (!root || !message || writeBusy) return;
    // An amend may only reword the commit, so a staged change is optional.
    if (!amend && stagedCount === 0) return;
    const amending = amend;
    void runWrite(
      async () => {
        let result: GitCommitResult;
        try {
          result = amending
            ? await amendGit(message, false, { workspaceId: workspace?.id, rootPath: root.path })
            : await commitGit(message, { workspaceId: workspace?.id, rootPath: root.path });
        } catch (error) {
          // The guard comes from git: the commit is already on the remote, so
          // ask before rewriting it instead of failing quietly.
          if (amending && gitErrorCode(error) === "GIT_AMEND_PUBLISHED") {
            setAmendConfirm(true);
            return;
          }
          throw error;
        }
        finishCommit(result, amending);
      },
      undefined,
      true,
    );
  });

  const confirmAmend = () => {
    const root = activeCommitRoot;
    const message = commitMessage.trim();
    if (!root || !message) return;
    setAmendConfirm(false);
    void runWrite(
      async () => {
        const result = await amendGit(message, true, {
          workspaceId: workspace?.id,
          rootPath: root.path,
        });
        finishCommit(result, true);
      },
      undefined,
      true,
    );
  };

  const toggleDir = useCallback((key: string) => {
    setExpandedDirs((current) => ({ ...current, [key]: !(current[key] ?? true) }));
  }, []);

  const filteredHistory = useMemo(() => {
    const query = filter.trim().toLowerCase();
    if (!query) return history;
    return history.filter(
      (commit) =>
        commit.summary.toLowerCase().includes(query) ||
        commit.body.toLowerCase().includes(query) ||
        commit.author.toLowerCase().includes(query) ||
        commit.shortId.startsWith(query) ||
        commit.id.startsWith(query),
    );
  }, [history, filter]);

  const hasMore = history.length >= historyLimit && historyLimit < HISTORY_MAX;
  const historyAtCap = history.length >= HISTORY_MAX;

  const refresh = () => {
    if (!workspaceId) return;
    // An explicit refresh also re-reads the log, even when HEAD did not move.
    if (tab === "history") setHistoryNonce((value) => value + 1);
    setRefreshing(true);
    void refreshGit(workspaceId).finally(() => setRefreshing(false));
  };

  const openEntry = useStableHandler((entry: GitStatusEntry) => {
    // Passing the active workspace id keeps multi-root diffs in the group's tab
    // set; the store resolves the owning root for the relative path.
    openDiff(entry.path, entry.status, undefined, workspace?.id);
  });

  // Viewed marks (store/slices/review.ts): row checkbox, context menu, ⌥V.
  const toggleViewedRow = useStableHandler((entry: GitStatusEntry, rootPath: string) => {
    void toggleReviewed(rootPath, entry.relPath).then((ok) => {
      if (!ok) show(t("git.review.markFailed"), "error");
    });
  });

  // "Write commit message" from the finished review bar (and ⌥] past the
  // last file): open the commit box and put the caret in it.
  const focusCommitBox = useStableHandler(() => {
    const box = document.querySelector<HTMLElement>(".git-panel [data-commit-box]");
    if (!box) return;
    if (box.getAttribute("data-commit-collapsed") === "true") {
      box.querySelector<HTMLElement>(".git-commit-box__collapse")?.click();
    }
    requestAnimationFrame(() => box.querySelector<HTMLTextAreaElement>(".git-commit-box__input")?.focus());
  });
  const seenDoneToken = useRef(reviewDoneToken);
  useEffect(() => {
    if (reviewDoneToken === seenDoneToken.current) return;
    seenDoneToken.current = reviewDoneToken;
    setTab("changes");
    focusCommitBox();
  }, [reviewDoneToken, focusCommitBox]);

  const handleContext = useCallback(
    (event: React.MouseEvent, entry: GitStatusEntry) => {
      event.preventDefault();
      setMenu({
        x: event.clientX,
        y: event.clientY,
        entry,
        rootPath: entryRootPath(entry, workspacePath ?? ""),
      });
    },
    [workspacePath],
  );

  /** The same write actions as the row buttons, for the row's context menu. */
  const rowMenuActions = (target: ContextState): MenuEntry[] => {
    const { entry } = target;
    const file: GitTreeFile = {
      kind: "file",
      name: entry.relPath.slice(entry.relPath.lastIndexOf("/") + 1),
      relPath: entry.relPath,
      entry,
      oldPath: entry.oldPath ?? null,
    };
    const run = (action: GitRowAction) => () => handleAction(action, [file], target.rootPath);
    if (entry.status === "conflicted") {
      return [{ id: "resolve", label: t("git.markResolved"), icon: Check, disabled: writeBusy, onSelect: run("stage") }];
    }
    if (entry.staged) {
      return [{ id: "unstage", label: t("git.unstage"), icon: Minus, disabled: writeBusy, onSelect: run("unstage") }];
    }
    const untracked = entry.status === "untracked";
    return [
      { id: "stage", label: t("git.stage"), icon: Plus, disabled: writeBusy, onSelect: run("stage") },
      {
        id: "discard",
        label: untracked ? t("git.deleteUntracked") : t("git.discard"),
        icon: untracked ? Trash2 : Undo2,
        danger: true,
        disabled: writeBusy,
        onSelect: run("discard"),
      },
    ];
  };

  const changeCommitMessage = useStableHandler((value: string) => {
    setCommitMessage(value);
    if (writeError) setWriteError(null);
  });

  const menuItems: MenuEntry[] = menu
    ? [
        {
          id: "diff",
          label: t("git.openDiff"),
          icon: FileDiff,
          onSelect: () => openEntry(menu.entry),
        },
        {
          id: "file",
          label: t("git.openFile"),
          icon: ACTION_ICON.openFile,
          onSelect: () => openFile(menu.entry.path, { workspaceId: workspace?.id }),
        },
        {
          id: "reveal",
          label: t("git.revealFile"),
          icon: ACTION_ICON.reveal,
          onSelect: () => void revealPath(menu.entry.path),
        },
        {
          id: "viewed",
          label: reviewMarks[menu.rootPath]?.[menu.entry.relPath]
            ? t("git.review.unmarkViewed")
            : t("git.review.markViewed"),
          icon: reviewMarks[menu.rootPath]?.[menu.entry.relPath] ? Circle : CircleCheck,
          shortcut: shortcut("alt+v"),
          onSelect: () => toggleViewedRow(menu.entry, menu.rootPath),
        },
        { id: "sep-write", separator: true },
        ...rowMenuActions(menu),
        { id: "sep", separator: true },
        {
          id: "copy",
          label: t("git.copyRelativePath"),
          icon: ACTION_ICON.copyRelativePath,
          onSelect: () => void copy(menu.entry.relPath, t("git.copied"), t("git.copyFailed")),
        },
        {
          id: "copy-absolute",
          label: t("git.copyAbsolutePath"),
          icon: ACTION_ICON.copyPath,
          onSelect: () => void copy(menu.entry.path, t("git.copied"), t("git.copyFailed")),
        },
      ]
    : [];

  const openCommitMenu = (event: React.MouseEvent, commit: GitCommit) => {
    event.preventDefault();
    event.stopPropagation();
    setCommitMenu({
      x: event.clientX,
      y: event.clientY,
      commit,
      rootPath: historyWorkspacePath ?? workspacePath ?? "",
    });
  };

  const openCommitMenuAtButton = (
    event: React.MouseEvent<HTMLButtonElement>,
    commit: GitCommit,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setCommitMenu({
      x: rect.right,
      y: rect.bottom + 4,
      commit,
      rootPath: historyWorkspacePath ?? workspacePath ?? "",
    });
  };

  const copyCommitDiff = async (target: CommitContextState) => {
    if (diffCopying) return;
    if (!target.rootPath) {
      show(t("git.copyFailed"), "error");
      return;
    }
    setDiffCopying(true);
    try {
      const patch = await buildCommitPatch(target.rootPath, target.commit.id);
      await copy(patch, t("git.copied"), t("git.copyFailed"));
    } catch (reason: unknown) {
      show(t("git.copyFailed") + " · " + errorMessage(reason), "error");
    } finally {
      setDiffCopying(false);
    }
  };

  const commitMenuItems: MenuEntry[] = commitMenu
    ? [
        {
          id: "open",
          label: t("git.openCommit"),
          icon: GitCommitHorizontal,
          onSelect: () =>
            openCommit(commitMenu.commit.id, {
              workspaceId: workspace?.id,
              rootPath: commitMenu.rootPath || undefined,
            }),
        },
        {
          id: "compare-worktree",
          label: t("git.range.compareWorktree"),
          icon: GitPullRequestArrow,
          onSelect: () =>
            openRangeCompare({
              workspaceId: workspace?.id,
              rootPath: commitMenu.rootPath || workspace?.path || "",
              base: commitMenu.commit.id,
              head: GIT_WORKTREE_REV,
              mode: "direct",
            }),
        },
        {
          id: "compare-head",
          label: t("git.range.compareHead"),
          icon: GitPullRequestArrow,
          onSelect: () =>
            openRangeCompare({
              workspaceId: workspace?.id,
              rootPath: commitMenu.rootPath || workspace?.path || "",
              base: commitMenu.commit.id,
              head: "HEAD",
              mode: "direct",
            }),
        },
        { id: "sep-hash", separator: true },
        {
          id: "copy-hash",
          label: t("git.copyHash"),
          icon: Hash,
          onSelect: () =>
            void copy(commitMenu.commit.id, t("git.hashCopied"), t("git.copyFailed")),
        },
        {
          id: "copy-short-hash",
          label: t("git.copyShortHash"),
          icon: FileDigit,
          onSelect: () =>
            void copy(
              shortCommitHash(commitMenu.commit),
              t("git.copied"),
              t("git.copyFailed"),
            ),
        },
        {
          id: "copy-message",
          label: t("git.copyMessage"),
          icon: MessageSquare,
          disabled: !commitMenu.commit.summary.trim(),
          onSelect: () =>
            void copy(commitMessageText(commitMenu.commit), t("git.copied"), t("git.copyFailed")),
        },
        {
          id: "copy-author",
          label: t("git.copyAuthorTime"),
          icon: UserRound,
          onSelect: () =>
            void copy(
              commitAuthorTime(commitMenu.commit, language),
              t("git.copied"),
              t("git.copyFailed"),
            ),
        },
        { id: "sep-diff", separator: true },
        {
          id: "copy-diff",
          label: t("git.copyDiff"),
          icon: FileDiff,
          disabled: diffCopying,
          onSelect: () => void copyCommitDiff(commitMenu),
        },
      ]
    : [];

  const focusSibling = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container =
      event.currentTarget.closest(".git-commits") ??
      event.currentTarget.closest(".git-group__rows") ??
      event.currentTarget.parentElement;
    if (!container) return;
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-git-row]"));
    const index = rows.indexOf(event.currentTarget);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? index + 1 : index - 1;
    rows[Math.min(rows.length - 1, Math.max(0, next))]?.focus();
  };

  const renderSection = (
    section: GitSectionId,
    groupEntries: GitStatusEntry[],
    rootPath: string,
  ) => {
    if (groupEntries.length === 0) return null;
    const label =
      section === "staged"
        ? t("git.staged")
        : section === "changes"
          ? t("git.unstaged")
          : section === "untracked"
            ? t("git.untracked")
            : t("git.conflicted");
    return (
      <ChangesSection
        key={section}
        section={section}
        label={label}
        entries={groupEntries}
        rootPath={rootPath}
        mode={changesView}
        expanded={expandedDirs}
        busy={writeBusy}
        onToggleDir={toggleDir}
        onOpen={openEntry}
        onContextMenu={handleContext}
        onAction={handleAction}
        onSectionStage={stageSection}
        onSectionUnstage={unstageSection}
        onSectionDiscard={discardSection}
        viewed={reviewMarks[rootPath]}
        stale={reviewStale[rootPath]}
        onToggleViewed={toggleViewedRow}
      />
    );
  };

  const renderSections = (statuses: GitStatusEntry[], rootPath: string) => {
    const groups = groupStatuses(statuses);
    return (
      <>
        {renderSection("staged", groups.staged, rootPath)}
        {renderSection("changes", groups.changed, rootPath)}
        {renderSection("untracked", groups.untracked, rootPath)}
        {renderSection("conflicted", groups.conflicted, rootPath)}
      </>
    );
  };


  const renderMultiChanges = () => {
    return (
      <div className="git-roots">
        {roots.map((root) => {
          const rootInfo = rootGitInfo[root.id];
          const statuses = rootGitStatus[root.id] ?? EMPTY_STATUS;
          const rootGrouped = groupStatuses(statuses);
          const collapsed = collapsedGitRoots.has(root.id);
          return (
            <section
              className={clsx("git-root-section", collapsed && "is-collapsed")}
              key={root.id}
              aria-label={root.name}
            >
              <header
                className="git-root-head"
                role="button"
                tabIndex={0}
                aria-expanded={!collapsed}
                onClick={() => toggleGitRoot(root.id)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  toggleGitRoot(root.id);
                }}
              >
                {collapsed ? (
                  <LineIcon icon={ChevronRight} size={12} aria-hidden="true" />
                ) : (
                  <LineIcon icon={ChevronDown} size={12} aria-hidden="true" />
                )}
                <LineIcon icon={GitBranch} size={12} aria-hidden="true" />
                <span className="git-root-name" title={root.path}>
                  {root.name}
                </span>
                {root.isGit ? (
                  <span className="git-root-branch">{rootInfo?.branch ?? root.gitBranch ?? "…"}</span>
                ) : null}
                {statuses.length > 0 ? (
                  <span className="git-root-count">{statuses.length}</span>
                ) : null}
              </header>
              {collapsed ? null : (
              <div className="git-root-body">
                {!root.isGit ? (
                  <div className="git-root-empty">{t("git.noRepo")}</div>
                ) : rootInfo === undefined ? (
                  <div className="git-loading">
                    <Spinner size={13} />
                    <span>{t("git.loading")}</span>
                  </div>
                ) : rootInfo === null ? (
                  <div className="git-root-empty">{t("git.error")}</div>
                ) : rootGrouped.total === 0 ? (
                  <div className="git-root-empty">{t("git.clean")}</div>
                ) : (
                  renderSections(statuses, root.path)
                )}
              </div>
              )}
            </section>
          );
        })}
      </div>
    );
  };

  const renderNoFolder = () => (
    <EmptyState
      icon={GitBranch}
      title={t("explorer.noWorkspace")}
      compact
      action={
        <button
          type="button"
          className="lm-btn lm-btn--soft lm-btn--sm"
          data-action="open-folder"
          onClick={() => void addWorkspaceInteractive()}
        >
          {t("workspace.addFolder")}
        </button>
      }
    />
  );

  const renderChanges = () => {
    if (isMulti) return renderMultiChanges();
    if (!workspace) return renderNoFolder();
    if (!workspace.isGit) {
      return (
        <EmptyState
          icon={GitBranch}
          title={t("git.noRepo")}
          description={compactHomePath(workspace.path)}
          compact
        />
      );
    }
    if (loadingStatus) {
      return (
        <div className="git-loading">
          <Spinner size={15} />
          <span>{t("git.loading")}</span>
        </div>
      );
    }
    if (info === null) {
      return (
        <div className="git-error">
          <span className="git-error__icon">
            <LineIcon icon={CircleAlert} size={20} />
          </span>
          <div className="git-clean__title">{t("git.error")}</div>
          <p className="git-clean__hint">{compactHomePath(workspace.path)}</p>
          <button type="button" className="lm-btn lm-btn--soft lm-btn--sm" onClick={refresh}>
            {t("common.retry")}
          </button>
        </div>
      );
    }
    if (grouped.total === 0) {
      return (
        <div className="git-clean">
          <span className="git-clean__icon">
            <LineIcon icon={CircleCheck} size={20} />
          </span>
          <div className="git-clean__title">{t("git.clean")}</div>
          <p className="git-clean__hint">{t("git.cleanHint")}</p>
        </div>
      );
    }
    return <div className="git-changes">{renderSections(changeEntries, workspace.path)}</div>;
  };

  const renderHistory = () => {
    if (!hasWorkspace) return renderNoFolder();
    if (isMulti) {
      if (!activeHistoryRoot || !activeHistoryRoot.isGit) {
        return <EmptyState icon={GitBranch} title={t("git.noRepo")} compact />;
      }
    } else if (!workspace?.isGit) {
      return <EmptyState icon={GitBranch} title={t("git.noRepo")} compact />;
    }
    return (
      <div className="git-history">
        {isMulti && gitRoots.length > 1 ? (
          <div className="git-root-selector" role="tablist" aria-label={t("sidebar.git")}>
            {gitRoots.map((root) => (
              <button
                key={root.id}
                type="button"
                role="tab"
                aria-selected={root.id === activeHistoryRoot?.id}
                className={clsx("git-root-chip", root.id === activeHistoryRoot?.id && "is-active")}
                title={root.path}
                onClick={() => setHistoryRootPath(root.path)}
              >
                <LineIcon icon={GitBranch} size={10} aria-hidden="true" />
                <span className="git-root-chip__name">{root.name}</span>
              </button>
            ))}
          </div>
        ) : null}
        <TextField
          className="git-history__filter"
          inputSize="sm"
          icon={<LineIcon icon={Search} size={14} />}
          placeholder={t("git.filterPlaceholder")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          aria-label={t("git.filterPlaceholder")}
        />
        {historyError ? (
          <div className="git-history__error">
            <LineIcon icon={CircleAlert} size={16} />
            <span>{t("git.error")}</span>
            <p>{historyError}</p>
            <button type="button" className="lm-btn lm-btn--soft lm-btn--sm" onClick={() => setHistoryNonce((value) => value + 1)}>
              {t("common.retry")}
            </button>
          </div>
        ) : null}
        {historyLoading && history.length === 0 ? (
          <div className="git-loading">
            <Spinner size={15} />
            <span>{t("git.loading")}</span>
          </div>
        ) : null}
        {!historyError && historyLoading === false && history.length === 0 ? (
          <EmptyState icon={GitCommitHorizontal} title={t("git.noHistory")} compact />
        ) : null}
        {history.length > 0 && filteredHistory.length === 0 ? (
          <EmptyState icon={Search} title={t("git.historyFilterEmpty")} compact />
        ) : null}
        <div className="git-commits">
          {filteredHistory.map((commit) => {
            const initial = (commit.author.trim()[0] ?? "?").toUpperCase();
            return (
              <div className="git-commit-wrap" key={commit.id}>
                <button
                  type="button"
                  data-git-row
                  data-commit-id={commit.id}
                  className="git-commit"
                  title={commit.summary}
                  onClick={() =>
                    openCommit(commit.id, {
                      workspaceId: workspace?.id,
                      rootPath: historyWorkspacePath ?? undefined,
                    })
                  }
                  onContextMenu={(event) => openCommitMenu(event, commit)}
                  onKeyDown={focusSibling}
                >
                  <span className="git-commit__avatar" aria-hidden="true">
                    {initial}
                  </span>
                  <span className="git-commit__text">
                    <span className="git-commit__summary">{commit.summary || commit.shortId}</span>
                    <CommitRefs refs={commit.refs} localOnly={commit.localOnly} />
                    <span className="git-commit__meta">
                      <span className="git-commit__author">{commit.author}</span>
                      <span className="git-commit__dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{formatTime(normalizeTime(commit.time), language)}</span>
                      <span className="git-commit__hash">{commit.shortId}</span>
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="git-commit__more"
                  aria-label={t("git.commitActions")}
                  data-tip={t("git.moreActions")}
                  data-tip-pos="left"
                  data-commit-more
                  onClick={(event) => openCommitMenuAtButton(event, commit)}
                  onContextMenu={(event) => openCommitMenu(event, commit)}
                >
                  <LineIcon icon={MoreHorizontal} size={14} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
        {historyLoading && history.length > 0 ? (
          <div className="git-history__more">
            <Spinner size={13} />
          </div>
        ) : null}
        {hasMore && filter.trim() ? (
          <div className="git-root-empty" data-history-note="partial">
            {t("git.historyFilterPartial", { n: history.length })}
          </div>
        ) : null}
        {hasMore ? (
          <button
            type="button"
            className="git-history__load"
            onClick={() => setHistoryLimit(nextHistoryLimit)}
            disabled={historyLoading}
          >
            {t("git.loadMore")}
          </button>
        ) : null}
        {historyAtCap ? (
          <div className="git-root-empty" data-history-note="cap">
            {t("git.historyCap", { n: HISTORY_MAX })}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="git-panel">
      <header className="git-head">
        <div className="git-head__text">
          {/* The switch is the panel title: a heading above it repeated
              "Changes" and cost a row of the sidebar. */}
          <div className="git-tabs">
            <Segmented
              size="sm"
              value={tab}
              onChange={(value) => setTab(value as PanelTab)}
              options={[
                {
                  value: "changes",
                  label: (
                    <span className="git-tab">
                      {t("git.changes")}
                      {grouped.total > 0 ? <span className="git-tab__count">{grouped.total}</span> : null}
                    </span>
                  ),
                },
                { value: "history", label: t("git.history") },
              ]}
            />
          </div>
          <div className="git-head__repo">
            {isMulti ? null : (
              <>
                <LineIcon icon={GitBranch} size={12} aria-hidden="true" />
                <span className="git-head__branch">{branchLabel}</span>
              </>
            )}
            {isMulti ? (
              <span
                className="git-root-total"
                title={workspace?.specPath ?? workspace?.path}
              >
                {t("workspace.foldersCount", { count: roots.length })}
              </span>
            ) : null}
            {isRepo && info && info.ahead > 0 ? (
              <span className="git-pill git-pill--ahead" title={t("git.ahead", { n: info.ahead })}>
                <LineIcon icon={ArrowUp} size={10} aria-hidden="true" />
                {info.ahead}
              </span>
            ) : null}
            {isRepo && info && info.behind > 0 ? (
              <span className="git-pill git-pill--behind" title={t("git.behind", { n: info.behind })}>
                <LineIcon icon={ArrowDown} size={10} aria-hidden="true" />
                {info.behind}
              </span>
            ) : null}
          </div>
        </div>
        {tab === "history" ? (
          <IconButton
            icon={RefreshCw}
            size="sm"
            label={t("git.refresh")}
            className={clsx("git-head__refresh", refreshing && "is-busy")}
            onClick={refresh}
            disabled={!workspaceId || !isRepo}
          />
        ) : null}
      </header>

      {tab === "changes" && isRepo ? (
        <div className="git-actions" role="toolbar" aria-label={t("git.changes")}>
          <button
            type="button"
            className="git-action git-action--icon"
            data-action="stage-all-changes"
            data-root-path={activeCommitRoot?.path}
            aria-label={
              activeCommitRoot
                ? t("git.stageAllChangesHint", { root: activeCommitRoot.name })
                : t("git.stageAll")
            }
            title={
              activeCommitRoot
                ? t("git.stageAllChangesHint", { root: activeCommitRoot.name })
                : t("git.stageAll")
            }
            disabled={!activeCommitRoot || stageAllChangesPaths.length === 0 || writeBusy}
            onClick={stageAllChanges}
          >
            <LineIcon icon={Plus} size={14} aria-hidden="true" />
          </button>
          <div className="git-view-toggle" role="group" aria-label={t("git.changesView")}>
            <button
              type="button"
              className={clsx("git-view-btn", changesView === "tree" && "is-active")}
              data-view="tree"
              aria-pressed={changesView === "tree"}
              aria-label={t("git.viewTree")}
              title={t("git.viewTree")}
              onClick={() => setChangesView("tree")}
            >
              <LineIcon icon={ListTree} size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={clsx("git-view-btn", changesView === "flat" && "is-active")}
              data-view="flat"
              aria-pressed={changesView === "flat"}
              aria-label={t("git.viewFlat")}
              title={t("git.viewFlat")}
              onClick={() => setChangesView("flat")}
            >
              <LineIcon icon={List} size={14} aria-hidden="true" />
            </button>
          </div>
          {changesView === "tree" ? (
            <button
              type="button"
              className="git-action git-action--icon"
              data-action="toggle-all-dirs"
              aria-label={allChangesCollapsed ? t("git.expandAllDirs") : t("git.collapseAllDirs")}
              title={allChangesCollapsed ? t("git.expandAllDirs") : t("git.collapseAllDirs")}
              aria-pressed={allChangesCollapsed}
              onClick={toggleAllChanges}
            >
              {allChangesCollapsed ? (
                <LineIcon icon={ChevronsDown} size={14} aria-hidden="true" />
              ) : (
                <LineIcon icon={ChevronsUp} size={14} aria-hidden="true" />
              )}
            </button>
          ) : null}
          {grouped.total > 0 ? (
            <button
              type="button"
              className="git-action git-action--icon"
              data-action="open-story-diff"
              aria-label={t("git.story.open")}
              title={t("git.story.open")}
              onClick={() => {
                const targetRoot = (isMulti ? gitRoots[0]?.path : workspace?.path) ?? "";
                if (targetRoot) useAppStore.getState().openWorktreeStory(targetRoot, workspace?.id);
              }}
            >
              <LineIcon icon={ScrollText} size={14} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="git-action git-action--sync"
            data-action="sync"
            aria-label={t("git.sync")}
            aria-busy={syncBusy ? "true" : "false"}
            title={
              syncInfo?.upstream
                ? t("git.syncTitle", { upstream: syncInfo.upstream })
                : t("git.syncNoUpstream")
            }
            disabled={!syncable || writeBusy}
            onClick={sync}
          >
            {syncBusy ? (
              <Spinner size={12} />
            ) : (
              <LineIcon icon={CloudDownload} size={14} aria-hidden="true" />
            )}
            <span>{t("git.sync")}</span>
            {syncInfo && syncInfo.behind > 0 ? (
              <span className="git-action__count" data-behind={syncInfo.behind}>
                {syncInfo.behind}
              </span>
            ) : null}
          </button>
        </div>
      ) : null}

      <div className="git-body">{tab === "changes" ? renderChanges() : renderHistory()}</div>

      {tab === "changes" && isRepo ? (
        <CommitComposer
          message={commitMessage}
          onMessageChange={changeCommitMessage}
          stagedCount={stagedCount}
          amend={amend}
          onAmendChange={changeAmend}
          amendable={amendable}
          busy={writeBusy}
          error={writeError}
          onCommit={commit}
          roots={isMulti ? commitRoots : undefined}
          activeRootPath={activeCommitRoot?.path ?? null}
          onSelectRoot={setCommitRootPath}
        />
      ) : null}

      {isRepo && info ? (
        <footer className="git-foot">
          <span className="git-foot__path" title={info.root}>
            {compactHomePath(info.root)}
          </span>
          {info.upstream ? <span className="git-foot__upstream">{info.upstream}</span> : null}
        </footer>
      ) : null}

      {menu ? (
        <Menu x={menu.x} y={menu.y} items={menuItems} onClose={() => setMenu(null)} />
      ) : null}
      {commitMenu ? (
        <Menu
          x={commitMenu.x}
          y={commitMenu.y}
          items={commitMenuItems}
          minWidth={224}
          onClose={() => setCommitMenu(null)}
        />
      ) : null}
      <DiscardDialog
        request={discardRequest}
        busy={writeBusy}
        error={discardError}
        onCancel={cancelDiscard}
        onConfirm={() => void confirmDiscard()}
      />      <AmendDialog
        open={amendConfirm}
        busy={writeBusy}
        onCancel={() => setAmendConfirm(false)}
        onConfirm={confirmAmend}
      />
      {toast ? (
        <div
          className={"git-toast git-toast--" + toast.tone}
          role={toast.tone === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {toast.tone === "error" ? <LineIcon icon={CircleAlert} size={14} /> : <LineIcon icon={Check} size={14} />}
          <span>{toast.message}</span>
        </div>
      ) : null}
    </div>
  );
}
