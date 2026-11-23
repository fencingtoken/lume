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
  FileText,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
  Search,
} from "lucide-react";
import type { GitCommit, GitStatusEntry } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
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
import "./git.css";

type PanelTab = "changes" | "history";

interface ContextState {
  x: number;
  y: number;
  entry: GitStatusEntry;
}

function normalizeTime(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

export function GitPanel() {
  const t = useT();
  const language = useLanguage();
  const workspace = useAppStore((state) =>
    state.workspaces.find((item) => item.id === state.activeWorkspaceId) ?? null,
  );
  const workspaceId = workspace?.id ?? null;
  const workspacePath = workspace?.path ?? null;
  const info = useAppStore((state) => (workspaceId ? state.gitInfo[workspaceId] : null));
  const entries = useAppStore((state) => (workspaceId ? state.gitStatus[workspaceId] : undefined));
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
  const [historyLimit, setHistoryLimit] = useState(100);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);
  const [menu, setMenu] = useState<ContextState | null>(null);
  const requestId = useRef(0);

  const hasWorkspace = Boolean(workspace && workspacePath);
  const isRepo = Boolean(workspace?.isGit) && info !== null;
  const loadingStatus = hasWorkspace && workspace?.isGit && entries === undefined;
  const branchLabel =
    info === undefined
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
    if (tab !== "history" || !workspacePath) return;
    let cancelled = false;
    const current = requestId.current + 1;
    requestId.current = current;
    setHistoryLoading(true);
    setHistoryError(null);
    api
      .gitLog(workspacePath, null, historyLimit)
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
  }, [tab, workspacePath, historyLimit, gitVersion, historyNonce]);

  const grouped = useMemo(() => {
    const all = entries ?? [];
    return {
      staged: all.filter((entry) => entry.staged && entry.status !== "conflicted"),
      changed: all.filter(
        (entry) => !entry.staged && entry.status !== "untracked" && entry.status !== "conflicted",
      ),
      untracked: all.filter((entry) => !entry.staged && entry.status === "untracked"),
      conflicted: all.filter((entry) => entry.status === "conflicted"),
      total: all.length,
    };
  }, [entries]);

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
    openDiff(entry.path, entry.status);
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
          onSelect: () => openFile(menu.entry.path),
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

  const focusSibling = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container = event.currentTarget.parentElement;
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

  const renderChanges = () => {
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
    if (!workspace?.isGit) {
      return <EmptyState icon={GitBranch} title={t("git.noRepo")} compact />;
    }
    return (
      <div className="git-history">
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
              <button
                key={commit.id}
                type="button"
                data-git-row
                className="git-commit"
                title={commit.summary}
                onClick={() => openCommit(commit.id)}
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
    </div>
  );
}