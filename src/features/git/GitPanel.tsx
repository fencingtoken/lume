import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleAlert,
  CircleCheck,
  Copy,
  FileDiff,
  FileDigit,
  FileText,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  Hash,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
  Search,
  UserRound,
} from "lucide-react";
import type { GitCommit, GitStatusEntry } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { rootsOf, useAppStore } from "@/store/appStore";
import { api, copyText, revealPath } from "@/lib/ipc";
import { formatTime } from "@/lib/format";
import { compactHomePath } from "@/lib/path";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { TextField } from "@/ui/TextField";
import { Menu, type MenuEntry } from "@/ui/Menu";
import {
  fileBase,
  fileDir,
  STATUS_LABEL_KEY,
  STATUS_LETTER,
} from "./diffModel";
import { buildCommitPatch, commitAuthorTime, shortCommitHash } from "./commitActions";
import { useGitCopy } from "./useGitCopy";
import "./git.css";

type PanelTab = "changes" | "history";

interface ContextState {
  x: number;
  y: number;
  entry: GitStatusEntry;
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

/** Bucket a status list into the four Changes sections (per root for groups). */
function groupStatuses(all: GitStatusEntry[]) {
  return {
    staged: all.filter((entry) => entry.staged && entry.status !== "conflicted"),
    changed: all.filter(
      (entry) => !entry.staged && entry.status !== "untracked" && entry.status !== "conflicted",
    ),
    untracked: all.filter((entry) => !entry.staged && entry.status === "untracked"),
    conflicted: all.filter((entry) => entry.status === "conflicted"),
    total: all.length,
  };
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
  const gitVersion = useAppStore((state) => state.gitVersion);
  const openDiff = useAppStore((state) => state.openDiff);
  const openFile = useAppStore((state) => state.openFile);
  const openCommit = useAppStore((state) => state.openCommit);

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

  const gitRoots = useMemo(() => roots.filter((root) => root.isGit), [roots]);
  const primaryGitRoot = gitRoots[0] ?? null;
  const primaryRootInfo = primaryGitRoot ? (rootGitInfo[primaryGitRoot.id] ?? null) : null;
  const activeHistoryRoot = useMemo(
    () => roots.find((root) => root.path === historyRootPath) ?? gitRoots[0] ?? null,
    [roots, historyRootPath, gitRoots],
  );
  const historyWorkspacePath = isMulti ? (activeHistoryRoot?.path ?? null) : workspacePath;
  const historyIsRepo = isMulti ? Boolean(activeHistoryRoot?.isGit) : Boolean(workspace?.isGit);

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
    setHistory([]);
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
  }, [tab, historyWorkspacePath, historyIsRepo, historyLimit, gitVersion, historyNonce]);

  const grouped = useMemo(() => groupStatuses(entries ?? []), [entries]);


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

  const hasMore = history.length >= historyLimit && historyLimit < 500;

  const refresh = () => {
    if (!workspaceId) return;
    setRefreshing(true);
    void refreshGit(workspaceId).finally(() => setRefreshing(false));
  };

  const openEntry = (entry: GitStatusEntry) => {
    // Passing the active workspace id keeps multi-root diffs in the group's tab
    // set; the store resolves the owning root for the relative path.
    openDiff(entry.path, entry.status, undefined, workspace?.id);
  };

  const handleContext = (event: React.MouseEvent, entry: GitStatusEntry) => {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, entry });
  };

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
          icon: FileText,
          onSelect: () => openFile(menu.entry.path, { workspaceId: workspace?.id }),
        },
        {
          id: "reveal",
          label: t("git.revealFile"),
          icon: FolderOpen,
          onSelect: () => void revealPath(menu.entry.path),
        },
        { id: "sep", separator: true },
        {
          id: "copy",
          label: t("git.copyRelativePath"),
          icon: Copy,
          onSelect: () => void copyText(menu.entry.relPath),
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
            void copy(commitMenu.commit.summary, t("git.copied"), t("git.copyFailed")),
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

  const renderGroup = (
    label: string,
    groupEntries: GitStatusEntry[],
    tone: string,
  ) => {
    if (groupEntries.length === 0) return null;
    return (
      <section className="git-group" aria-label={label}>
        <header className="git-group__head">
          <span className={"git-group__dot git-group__dot--" + tone} aria-hidden="true" />
          <span className="git-group__label">{label}</span>
          <span className="git-group__count">{groupEntries.length}</span>
        </header>
        <div className="git-group__rows">
          {groupEntries.map((entry) => {
            const dir = fileDir(entry.relPath);
            const statusLabel = t(STATUS_LABEL_KEY[entry.status]);
            return (
              <button
                key={entry.relPath + ":" + entry.staged + ":" + entry.status}
                type="button"
                data-git-row
                className="git-row"
                data-status={entry.status}
                title={entry.relPath}
                aria-label={entry.relPath + " — " + statusLabel}
                onClick={() => openEntry(entry)}
                onContextMenu={(event) => handleContext(event, entry)}
                onKeyDown={focusSibling}
              >
                <span className={"git-row__badge git-row__badge--" + entry.status} aria-hidden="true">
                  {STATUS_LETTER[entry.status]}
                </span>
                <span className="git-row__text">
                  <span className="git-row__name">{fileBase(entry.relPath)}</span>
                  {dir ? <span className="git-row__dir">{dir}</span> : null}
                </span>
                {entry.staged ? (
                  <span className="git-row__staged" title={t("git.staged")} aria-hidden="true">
                    <Check size={11} strokeWidth={2.4} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </section>
    );
  };

  const renderMultiChanges = () => {
    return (
      <div className="git-roots">
        {roots.map((root) => {
          const rootInfo = rootGitInfo[root.id];
          const statuses = rootGitStatus[root.id] ?? [];
          const rootGrouped = groupStatuses(statuses);
          return (
            <section className="git-root-section" key={root.id} aria-label={root.name}>
              <header className="git-root-head">
                <GitBranch size={11} strokeWidth={1.9} aria-hidden="true" />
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
                  <>
                    {renderGroup(t("git.staged"), rootGrouped.staged, "added")}
                    {renderGroup(t("git.unstaged"), rootGrouped.changed, "modified")}
                    {renderGroup(t("git.untracked"), rootGrouped.untracked, "untracked")}
                    {renderGroup(t("git.conflicted"), rootGrouped.conflicted, "conflicted")}
                  </>
                )}
              </div>
            </section>
          );
        })}
      </div>
    );
  };

  const renderChanges = () => {
    if (isMulti) return renderMultiChanges();
    if (!workspace) {
      return <EmptyState icon={GitBranch} title={t("git.noRepo")} description={t("git.cleanHint")} compact />;
    }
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
            <CircleAlert size={19} strokeWidth={1.7} />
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
            <CircleCheck size={20} strokeWidth={1.7} />
          </span>
          <div className="git-clean__title">{t("git.clean")}</div>
          <p className="git-clean__hint">{t("git.cleanHint")}</p>
        </div>
      );
    }
    return (
      <div className="git-changes">
        {renderGroup(t("git.staged"), grouped.staged, "added")}
        {renderGroup(t("git.unstaged"), grouped.changed, "modified")}
        {renderGroup(t("git.untracked"), grouped.untracked, "untracked")}
        {renderGroup(t("git.conflicted"), grouped.conflicted, "conflicted")}
      </div>
    );
  };

  const renderHistory = () => {
    if (!hasWorkspace) {
      return <EmptyState icon={GitBranch} title={t("git.noRepo")} compact />;
    }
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
                <GitBranch size={10} strokeWidth={2} aria-hidden="true" />
                <span className="git-root-chip__name">{root.name}</span>
              </button>
            ))}
          </div>
        ) : null}
        <TextField
          className="git-history__filter"
          inputSize="sm"
          icon={<Search size={13} />}
          placeholder={t("git.filterPlaceholder")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          aria-label={t("git.filterPlaceholder")}
        />
        {historyError ? (
          <div className="git-history__error">
            <CircleAlert size={16} />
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
                  <MoreHorizontal size={13} strokeWidth={2} aria-hidden="true" />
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
        {hasMore ? (
          <button
            type="button"
            className="git-history__load"
            onClick={() => setHistoryLimit((value) => Math.min(500, value + 100))}
            disabled={historyLoading}
          >
            {t("git.loadMore")}
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div className="git-panel">
      <header className="git-head">
        <div className="git-head__text">
          <h2 className="git-head__title">{t("git.title")}</h2>
          <div className="git-head__repo">
            <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" />
            <span className="git-head__branch">{branchLabel}</span>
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
                <ArrowUp size={10} strokeWidth={2.2} aria-hidden="true" />
                {info.ahead}
              </span>
            ) : null}
            {isRepo && info && info.behind > 0 ? (
              <span className="git-pill git-pill--behind" title={t("git.behind", { n: info.behind })}>
                <ArrowDown size={10} strokeWidth={2.2} aria-hidden="true" />
                {info.behind}
              </span>
            ) : null}
          </div>
        </div>
        <IconButton
          icon={RefreshCw}
          size="sm"
          label={t("git.refresh")}
          className={clsx("git-head__refresh", refreshing && "is-busy")}
          onClick={refresh}
          disabled={!workspaceId || !isRepo}
        />
      </header>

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

      <div className="git-body">{tab === "changes" ? renderChanges() : renderHistory()}</div>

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
      {toast ? (
        <div
          className={"git-toast git-toast--" + toast.tone}
          role={toast.tone === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {toast.tone === "error" ? <CircleAlert size={14} /> : <Check size={14} />}
          <span>{toast.message}</span>
        </div>
      ) : null}
    </div>
  );
}