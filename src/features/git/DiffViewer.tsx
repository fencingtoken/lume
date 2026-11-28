import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Binary,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleAlert,
  CircleCheck,
  ChevronsRight,
  FileText,
  Minus,
  Plus,
  Trash2,
  Undo2,
  Columns2,
  FileDiff,
  GitCommitHorizontal,
  History,
  RefreshCw,
  Rows2,
  WrapText,
} from "lucide-react";
import type { GitCommit, GitDiff, GitStatusEntry, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { rootPathForFile, useAppStore } from "@/store/appStore";
import { normalizeSlashes } from "@/lib/path";
import { api } from "@/lib/ipc";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import {
  DiffSurface,
  DiffWhitespaceToggle,
  type DiffNavState,
  type DiffSideLabels,
  type DiffSurfaceHandle,
} from "./DiffSurface";
import { setDiffWrap, useDiffWrap } from "./diffWrap";
import { ImageDiffSurface, isImageDiffPath } from "./ImageDiffSurface";
import { useWorktreeHunks } from "./hunkActions";
import {
  countLineStats,
  fileBase,
  fileDir,
  readDiffMode,
  STATUS_LABEL_KEY,
  STATUS_LETTER,
  writeDiffMode,
  type DiffMode,
} from "./diffModel";
import { DiscardDialog, type DiscardRequest } from "./DiscardDialog";
import { gitErrorText } from "./gitErrors";
import { useGitCopy } from "./useGitCopy";
import "./git.css";
import { LineIcon } from "@/ui/icon";
import { shortcut } from "@/lib/platform";

const EMPTY_PATHS: string[] = [];
const EMPTY_ENTRIES: GitStatusEntry[] = [];

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

export function DiffViewer({ tab, workspace }: ViewerProps) {
  const t = useT();
  const openCommit = useAppStore((state) => state.openCommit);
  const openFile = useAppStore((state) => state.openFile);
  const refreshToken = useAppStore((state) => state.refreshToken);
  const autoRefresh = useAppStore((state) => state.settings.autoRefresh !== false);
  const wordWrapSetting = useAppStore((state) => Boolean(state.settings.wordWrap));
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const workspaceFsRevision = useAppStore(
    (state) => state.fsRevision[workspace.id] ?? 0,
  );
  const workspaceChangedPaths = useAppStore(
    (state) => state.fsChangedPaths[workspace.id] ?? EMPTY_PATHS,
  );
  const diffTarget = tab.target.kind === "git-diff" ? tab.target : null;
  const commitId = diffTarget?.commitId ?? null;
  const relPath = diffTarget?.relPath ?? "";
  const absolutePath = diffTarget?.path ?? "";
  const tabStatus = diffTarget?.status ?? "modified";
  // A diff tab in a multi-root group belongs to the root that owns its path.
  const rootPath = rootPathForFile(workspace, absolutePath);
  // Diff-local wrapping (diffWrap.ts): on for prose by default, never written to settings.
  const diffWrap = useDiffWrap(relPath || absolutePath, wordWrapSetting);

  // The loaded diff remembers which file it belongs to. A refresh of the same
  // file keeps it on screen (no spinner flash, no CodeMirror rebuild, scroll
  // kept) while a different target never shows the previous file's contents.
  const targetKey = rootPath + "\u0000" + (commitId ?? "") + "\u0000" + relPath;
  const [loaded, setLoaded] = useState<{ key: string; diff: GitDiff | null } | null>(null);
  const diff = loaded?.key === targetKey ? loaded.diff : null;
  const historyRequest = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [mode, setMode] = useState<DiffMode>(readDiffMode);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyMenu, setHistoryMenu] = useState<{ x: number; y: number; items: GitCommit[] } | null>(
    null,
  );
  const surfaceRef = useRef<DiffSurfaceHandle>(null);
  const stageGit = useAppStore((state) => state.stageGit);
  const unstageGit = useAppStore((state) => state.unstageGit);
  const discardGit = useAppStore((state) => state.discardGit);
  const statusEntries = useAppStore((state) => state.gitStatus[workspace.id] ?? EMPTY_ENTRIES);
  const [writeBusy, setWriteBusy] = useState(false);
  const [discardRequest, setDiscardRequest] = useState<DiscardRequest | null>(null);
  const [discardError, setDiscardError] = useState<string | null>(null);
  const { toast, show } = useGitCopy();
  const [nav, setNav] = useState<DiffNavState>({ index: -1, count: 0 });
  const hasChanges = nav.count > 0;
  // Review progress (store/slices/review.ts): only working-tree diffs take part.
  const reviewable = !commitId && Boolean(relPath);
  const viewed = useAppStore((state) => (reviewable ? Boolean(state.reviewMarks[rootPath]?.[relPath]) : false));
  const changedSinceViewed = useAppStore((state) =>
    reviewable && !state.reviewMarks[rootPath]?.[relPath] ? Boolean(state.reviewStale[rootPath]?.[relPath]) : false,
  );
  const reviewStep = useAppStore((state) => state.reviewStep);
  const toggleReviewed = useAppStore((state) => state.toggleReviewed);
  const unmarkReviewed = useAppStore((state) => state.unmarkReviewed);
  const [reviewBusy, setReviewBusy] = useState(false);
  const markAndNext = async () => {
    if (reviewBusy) return;
    setReviewBusy(true);
    try {
      const result = await reviewStep(1, { onlyUnviewed: true, markCurrent: true, diff });
      if (result === "done") show(t("git.review.done"), "ok");
    } finally {
      setReviewBusy(false);
    }
  };
  const toggleViewed = () => {
    if (viewed) {
      unmarkReviewed(rootPath, relPath);
      return;
    }
    void toggleReviewed(rootPath, relPath).then((ok) => {
      if (!ok) show(t("git.review.markFailed"), "error");
    });
  };

  // Reload only when the file this diff represents changed. Builds routinely
  // write other files in the workspace; those used to bump gitVersion and made
  // every open diff reload every few seconds.
  const fsRelevant = workspaceChangedPaths.some(
    (path) =>
      path === relPath ||
      path.endsWith("/" + relPath) ||
      normalizeSlashes(relPath).startsWith(path + "/"),
  );
  useEffect(() => {
    setHistoryLoading(false);
    setHistoryMenu(null);
    // Leaving the file (or the tab unmounting) invalidates a pending history read.
    return () => {
      historyRequest.current += 1;
    };
  }, [targetKey]);

  useEffect(() => {
    if (!diffTarget || !fsRelevant) return;
    setReload((value) => value + 1);
  }, [workspaceFsRevision, fsRelevant, diffTarget]);

  useEffect(() => {
    if (!diffTarget) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const request = commitId
      ? api.gitCommitDiff(rootPath, commitId, relPath)
      : api.gitWorktreeDiff(rootPath, relPath);
    request
      .then((next) => {
        if (cancelled) return;
        setLoaded({ key: targetKey, diff: next });
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setLoaded(null);
        setError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rootPath, relPath, commitId, targetKey, refreshToken, gitMetadataVersion, reload]);

  const changeMode = (next: DiffMode) => {
    setMode(next);
    writeDiffMode(next);
  };

  const stats = useMemo(
    () => (diff && !diff.binary ? countLineStats(diff.original, diff.modified) : { additions: 0, deletions: 0 }),
    [diff],
  );

  const status = diff?.status ?? tabStatus;
  const isBinary = Boolean(diff?.binary);
  // Per-hunk stage / unstage / discard (hunkActions.ts); working-tree text diffs only.
  const hunkState = useWorktreeHunks({
    workspaceId: workspace.id,
    rootPath,
    relPath,
    enabled: !commitId && Boolean(diff) && !isBinary,
    notify: show,
  });
  const unchanged =
    Boolean(diff) && !isBinary && diff!.original === diff!.modified && status !== "deleted";

  // git_worktree_diff always compares HEAD with the file on disk, staged or
  // not; git_commit_diff compares a commit with its first parent. Only the
  // commit id reaches this tab, so the parent is written as <id>^.
  const shortCommit = commitId ? commitId.slice(0, 7) : "";
  const sideLabels: DiffSideLabels = commitId
    ? {
        original: shortCommit + "^",
        modified: shortCommit,
        originalTitle: t("git.diff.sideParentTitle", { id: shortCommit + "^" }),
        modifiedTitle: t("git.diff.sideCommitTitle", { id: shortCommit }),
      }
    : {
        original: t("git.diff.sideHead"),
        modified: t("git.diff.sideWorktree"),
        originalTitle: t("git.diff.sideHeadTitle"),
        modifiedTitle: t("git.diff.sideWorktreeTitle"),
      };

  // Working-tree diffs offer the same stage / unstage / discard as the Changes
  // pane, read from the live status of this file (commit diffs offer none).
  const fileEntries = useMemo(() => {
    if (commitId || !absolutePath) return EMPTY_ENTRIES;
    const target = normalizeSlashes(absolutePath);
    return statusEntries.filter((entry) => normalizeSlashes(entry.path) === target);
  }, [commitId, absolutePath, statusEntries]);
  const conflictedEntry = fileEntries.find((entry) => entry.status === "conflicted") ?? null;
  const unstagedEntry = fileEntries.find((entry) => !entry.staged && entry.status !== "conflicted") ?? null;
  const stagedEntry = fileEntries.find((entry) => entry.staged && entry.status !== "conflicted") ?? null;
  const writeOptions = { workspaceId: workspace.id, rootPath };

  const runWrite = async (task: () => Promise<void>, success: string) => {
    if (writeBusy) return;
    setWriteBusy(true);
    try {
      await task();
      show(success, "ok");
    } catch (reason: unknown) {
      show(gitErrorText(reason, t), "error");
    } finally {
      setWriteBusy(false);
    }
  };

  const stageEntry = (entry: GitStatusEntry, resolving: boolean) =>
    void runWrite(
      () => stageGit([entry.relPath], writeOptions),
      resolving ? t("git.resolvedSuccessOne") : t("git.stageSuccessOne"),
    );
  const unstageEntry = (entry: GitStatusEntry) =>
    void runWrite(() => unstageGit([entry.relPath], writeOptions), t("git.unstageSuccessOne"));
  const requestDiscard = (entry: GitStatusEntry) => {
    const untracked = entry.status === "untracked";
    setDiscardError(null);
    setDiscardRequest({
      workspaceId: workspace.id,
      rootPath,
      paths: [entry.relPath],
      trackedCount: untracked ? 0 : 1,
      untrackedCount: untracked ? 1 : 0,
    });
  };
  const confirmDiscard = async () => {
    const request = discardRequest;
    if (!request || writeBusy) return;
    setWriteBusy(true);
    setDiscardError(null);
    try {
      await discardGit(request.paths, request.untrackedCount > 0, writeOptions);
      setDiscardRequest(null);
      show(request.untrackedCount > 0 ? t("git.deleteSuccessOne") : t("git.discardSuccessOne"), "ok");
    } catch (reason: unknown) {
      setDiscardError(gitErrorText(reason, t));
    } finally {
      setWriteBusy(false);
    }
  };

  const openFileHistory = async (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    // A slow history read must not pop a menu for a file the tab has left.
    const request = historyRequest.current + 1;
    historyRequest.current = request;
    setHistoryLoading(true);
    let items: GitCommit[] = [];
    try {
      items = await api.gitFileHistory(rootPath, relPath, 30);
    } catch {
      items = [];
    }
    if (historyRequest.current !== request) return;
    setHistoryLoading(false);
    setHistoryMenu({ x: rect.left, y: rect.bottom + 6, items });
  };

  const historyItems: MenuEntry[] = historyMenu
    ? historyMenu.items.length === 0
      ? [{ id: "empty", label: t("git.noFileHistory"), icon: History, disabled: true }]
      : historyMenu.items.map((commit) => ({
          id: commit.id,
          label:
            commit.summary.length > 52 ? commit.summary.slice(0, 51).trimEnd() + "…" : commit.summary,
          icon: GitCommitHorizontal,
          shortcut: commit.shortId,
          onSelect: () =>
            openCommit(commit.id, { workspaceId: workspace.id, rootPath }),
        }))
    : [];

  if (!diffTarget) {
    return <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} />;
  }

  return (
    <div className="diff-root" data-loading={loading ? "true" : "false"}>
      <header className="diff-head">
        <div className="diff-head__main">
          <span className="diff-badge" data-status={status} aria-hidden="true">
            {STATUS_LETTER[status]}
          </span>
          <div className="diff-head__names">
            <span className="diff-head__name">{fileBase(relPath)}</span>
            {fileDir(relPath) ? <span className="diff-head__dir">{fileDir(relPath)}</span> : null}
          </div>
          <span className="diff-head__status" data-status={status}>
            {t(STATUS_LABEL_KEY[status])}
          </span>
          {diff && !isBinary && !unchanged ? (
            <span className="diff-stats" aria-label={t("git.changedFiles", { n: stats.additions + stats.deletions })}>
              <span className="diff-stats__add">{t("git.additions", { n: stats.additions })}</span>
              <span className="diff-stats__del">{t("git.deletions", { n: stats.deletions })}</span>
            </span>
          ) : null}
          {conflictedEntry || unstagedEntry || stagedEntry ? (
            <div className="diff-head__file-actions" role="group" aria-label={t("git.diff.fileActions")}>
              {conflictedEntry ? (
                <IconButton
                  icon={Check}
                  size="sm"
                  label={t("git.markResolved")}
                  data-action="diff-resolve"
                  disabled={writeBusy}
                  onClick={() => stageEntry(conflictedEntry, true)}
                />
              ) : unstagedEntry ? (
                <>
                  <IconButton
                    icon={Plus}
                    size="sm"
                    label={t("git.stage")}
                    data-action="diff-stage"
                    disabled={writeBusy}
                    onClick={() => stageEntry(unstagedEntry, false)}
                  />
                  <IconButton
                    icon={unstagedEntry.status === "untracked" ? Trash2 : Undo2}
                    size="sm"
                    variant="danger"
                    label={unstagedEntry.status === "untracked" ? t("git.deleteUntracked") : t("git.discard")}
                    data-action="diff-discard"
                    disabled={writeBusy}
                    onClick={() => requestDiscard(unstagedEntry)}
                  />
                </>
              ) : stagedEntry ? (
                <IconButton
                  icon={Minus}
                  size="sm"
                  label={t("git.unstage")}
                  data-action="diff-unstage"
                  disabled={writeBusy}
                  onClick={() => unstageEntry(stagedEntry)}
                />
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="diff-head__actions">
          {/* Two steppers that must not read alike: files move sideways
              (‹ File ›), changes move up and down inside the file (⌃ 1/N ⌄). */}
          {reviewable ? (
            <div className="diff-file-nav" role="group" aria-label={t("git.diff.fileNav")}>
              <IconButton
                icon={ChevronLeft}
                size="sm"
                label={t("git.review.prevFile")}
                data-action="review-prev-file"
                onClick={() => void reviewStep(-1)}
              />
              <span className="diff-file-nav__label" aria-hidden="true">
                {t("git.diff.fileNavShort")}
              </span>
              <IconButton
                icon={ChevronRight}
                size="sm"
                label={t("git.review.nextFile")}
                data-action="review-next-file"
                onClick={() => void reviewStep(1)}
              />
            </div>
          ) : null}
          {commitId ? (
            <button
              type="button"
              className="diff-commit-chip"
              onClick={() => openCommit(commitId, { workspaceId: workspace.id, rootPath })}
              title={t("git.commit") + " " + commitId.slice(0, 7)}
            >
              <LineIcon icon={ArrowLeft} size={12} aria-hidden="true" />
              <LineIcon icon={GitCommitHorizontal} size={12} aria-hidden="true" />
              <span className="diff-commit-chip__hash">{commitId.slice(0, 7)}</span>
            </button>
          ) : null}
          <div className="diff-nav" role="group" aria-label={t("git.changeCount", { current: Math.max(0, nav.index + 1), total: nav.count })}>
            <IconButton
              icon={ChevronUp}
              size="sm"
              label={t("git.prevChange")}
              onClick={() => surfaceRef.current?.prevChange()}
              disabled={!hasChanges || nav.index <= 0}
            />
            <span className="diff-nav__count" aria-live="polite">
              {t("git.changeCount", { current: Math.max(0, nav.index + 1), total: nav.count })}
            </span>
            <IconButton
              icon={ChevronDown}
              size="sm"
              label={t("git.nextChange")}
              onClick={() => surfaceRef.current?.nextChange()}
              disabled={!hasChanges || nav.index >= nav.count - 1}
            />
          </div>
          <span className="diff-head__sep" aria-hidden="true" />
          <IconButton
            icon={FileText}
            size="sm"
            label={t("git.openFileAtChange")}
            data-action="diff-open-file"
            disabled={!absolutePath || status === "deleted"}
            onClick={() =>
              openFile(absolutePath, {
                workspaceId: workspace.id,
                line: surfaceRef.current?.currentLine() ?? undefined,
                preview: false,
              })
            }
          />
          <IconButton
            icon={History}
            size="sm"
            label={t("git.fileHistory")}
            onClick={(event) => void openFileHistory(event)}
            disabled={historyLoading || !relPath}
            className={historyLoading ? "is-busy" : undefined}
          />
          <span className="diff-head__sep" aria-hidden="true" />
          <DiffWhitespaceToggle />
          <IconButton
            icon={WrapText}
            size="sm"
            label={t("git.diff.wrapHint")}
            data-action="diff-wrap"
            aria-pressed={diffWrap.wrap}
            active={diffWrap.wrap}
            onClick={() => setDiffWrap(diffWrap.kind, !diffWrap.wrap)}
          />
          <Segmented
            size="sm"
            value={mode}
            onChange={changeMode}
            options={[
              { value: "split", label: t("git.diffSplit"), icon: Columns2 },
              { value: "unified", label: t("git.diffUnified"), icon: Rows2 },
            ]}
          />
          {/* With auto refresh on the diff follows the file and the index by
              itself (watcher + git metadata); the button only matters when
              the user turned auto refresh off. */}
          {autoRefresh ? null : (
            <IconButton
              icon={RefreshCw}
              size="sm"
              label={t("common.refresh")}
              onClick={() => setReload((value) => value + 1)}
              className={loading ? "is-busy" : undefined}
            />
          )}
          {reviewable ? (
            <>
              <span className="diff-head__sep" aria-hidden="true" />
              <div className="diff-review" role="group" aria-label={t("shortcut.review")}>
                {viewed ? (
                  <IconButton
                    icon={CircleCheck}
                    size="sm"
                    className="diff-review__toggle is-viewed"
                    label={t("git.review.viewed") + " · " + t("git.review.unmarkViewed") + " · " + shortcut("alt+v")}
                    data-action="review-unmark"
                    aria-pressed="true"
                    onClick={toggleViewed}
                  />
                ) : (
                  <>
                    <IconButton
                      icon={Circle}
                      size="sm"
                      label={t("git.review.markViewed") + " · " + shortcut("alt+v")}
                      data-action="review-mark"
                      onClick={toggleViewed}
                    />
                    {/* The main review action reads as a button with words,
                        not an always-lit icon toggle. */}
                    <button
                      type="button"
                      className="lm-btn lm-btn--primary lm-btn--sm diff-review__next"
                      aria-label={t("git.review.markAndNext")}
                      aria-keyshortcuts="Alt+Shift+BracketRight"
                      title={t("git.review.markAndNext") + " · " + shortcut("alt+shift+]")}
                      data-action="review-mark-next"
                      disabled={reviewBusy}
                      onClick={() => void markAndNext()}
                    >
                      <span className="diff-review__next-text">{t("git.review.markAndNextShort")}</span>
                      <LineIcon icon={ChevronsRight} size={12} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </>
          ) : null}
        </div>
      </header>

      {changedSinceViewed ? (
        <div className="diff-review-note" role="status" data-review-stale>
          <LineIcon icon={CircleAlert} size={12} aria-hidden="true" />
          {t("git.review.changedSince")}
        </div>
      ) : null}
      <div className="diff-body">
        {loading && !diff ? (
          <div className="diff-state">
            <Spinner size={16} />
            <span>{t("common.loading")}</span>
          </div>
        ) : error ? (
          <div className="diff-state diff-state--error">
            <LineIcon icon={CircleAlert} size={20} />
            <div className="diff-state__title">{t("git.diffLoadError")}</div>
            <p className="diff-state__detail">{error}</p>
            <button type="button" className="lm-btn lm-btn--soft lm-btn--sm" onClick={() => setReload((value) => value + 1)}>
              {t("common.retry")}
            </button>
          </div>
        ) : !diff ? (
          <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} />
        ) : (diff.originalImage || diff.modifiedImage) && (isBinary || isImageDiffPath(relPath)) ? (
          <ImageDiffSurface
            originalSrc={diff.originalImage}
            modifiedSrc={diff.modifiedImage}
            alt={fileBase(relPath)}
          />
        ) : isBinary ? (
          <EmptyState
            icon={Binary}
            title={t("git.diffBinary")}
            description={fileBase(relPath)}
          />
        ) : unchanged ? (
          <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} description={fileBase(relPath)} />
        ) : (
          <DiffSurface
            ref={surfaceRef}
            original={diff.original}
            modified={diff.modified}
            path={absolutePath || relPath}
            mode={mode}
            wrap={diffWrap.wrap}
            sideLabels={sideLabels}
            autoFocusFirstChunk
            onNavChange={setNav}
            hunks={hunkState.hunks}
            hunkBusyId={hunkState.busyId}
            onHunkAction={hunkState.act}
          />
        )}
        {status === "deleted" && diff && !isBinary ? (
          <div className="diff-note">{t("git.status.deleted") + " · " + relPath}</div>
        ) : null}
      </div>

      {historyMenu ? (
        <Menu
          x={historyMenu.x}
          y={historyMenu.y}
          items={historyItems}
          minWidth={280}
          onClose={() => setHistoryMenu(null)}
        />
      ) : null}
      <DiscardDialog
        request={discardRequest}
        busy={writeBusy}
        error={discardError}
        onCancel={() => {
          setDiscardRequest(null);
          setDiscardError(null);
        }}
        onConfirm={() => void confirmDiscard()}
      />
      {toast ? (
        <div
          className={"git-toast git-toast--" + toast.tone}
          role={toast.tone === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          <LineIcon icon={toast.tone === "error" ? CircleAlert : Check} size={14} />
          <span>{toast.message}</span>
        </div>
      ) : null}
    </div>
  );
}