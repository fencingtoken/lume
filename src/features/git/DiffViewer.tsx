import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Binary,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Columns2,
  FileDiff,
  GitCommitHorizontal,
  History,
  RefreshCw,
  Rows2,
} from "lucide-react";
import type { GitCommit, GitDiff, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { rootPathForFile, useAppStore } from "@/store/appStore";
import { normalizeSlashes } from "@/lib/path";
import { api } from "@/lib/ipc";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { DiffSurface, type DiffNavState, type DiffSurfaceHandle } from "./DiffSurface";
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
import "./git.css";
import { LineIcon } from "@/ui/icon";

const EMPTY_PATHS: string[] = [];

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

export function DiffViewer({ tab, workspace }: ViewerProps) {
  const t = useT();
  const openCommit = useAppStore((state) => state.openCommit);
  const refreshToken = useAppStore((state) => state.refreshToken);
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
  const [nav, setNav] = useState<DiffNavState>({ index: -1, count: 0 });
  const hasChanges = nav.count > 0;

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
  const unchanged =
    Boolean(diff) && !isBinary && diff!.original === diff!.modified && status !== "deleted";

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
        </div>
        <div className="diff-head__actions">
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
          <IconButton
            icon={History}
            size="sm"
            label={t("git.fileHistory")}
            onClick={(event) => void openFileHistory(event)}
            disabled={historyLoading || !relPath}
            className={historyLoading ? "is-busy" : undefined}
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
          <IconButton
            icon={RefreshCw}
            size="sm"
            label={t("common.refresh")}
            onClick={() => setReload((value) => value + 1)}
            className={loading ? "is-busy" : undefined}
          />
        </div>
      </header>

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
            onNavChange={setNav}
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
    </div>
  );
}