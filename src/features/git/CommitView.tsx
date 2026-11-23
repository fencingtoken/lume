import { useEffect, useMemo, useRef, useState } from "react";
import {
  Binary,
  Calendar,
  Check,
  CircleAlert,
  Columns2,
  Copy,
  FileDiff,
  GitCommitHorizontal,
  Hash,
  RefreshCw,
  Rows2,
} from "lucide-react";
import type { GitCommitDetail, GitDiff, ViewerProps } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { api, copyText } from "@/lib/ipc";
import { formatDateTime, formatTime } from "@/lib/format";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { DiffSurface } from "./DiffSurface";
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

function normalizeTime(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function shortHash(value: string): string {
  return value.length > 12 ? value.slice(0, 12) : value;
}

export function CommitView({ tab, workspace }: ViewerProps) {
  const t = useT();
  const language = useLanguage();
  const commitId = tab.target.kind === "commit" ? tab.target.commitId : "";

  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffReload, setDiffReload] = useState(0);

  const [mode, setMode] = useState<DiffMode>(readDiffMode);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!commitId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .gitCommitDetail(workspace.path, commitId)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setDetail(null);
        setError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace.path, commitId, reload]);

  useEffect(() => {
    if (!detail) return;
    setSelected((current) =>
      current && detail.files.some((file) => file.path === current)
        ? current
        : detail.files[0]?.path ?? null,
    );
  }, [detail]);

  useEffect(() => {
    if (!detail || !selected) {
      setDiff(null);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    api
      .gitCommitDiff(workspace.path, commitId, selected)
      .then((next) => {
        if (!cancelled) setDiff(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setDiff(null);
        setDiffError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detail, selected, workspace.path, commitId, diffReload]);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const selectedFile = detail?.files.find((file) => file.path === selected) ?? null;

  const stats = useMemo(() => {
    const files = detail?.files ?? [];
    return files.reduce(
      (total, file) => ({
        additions: total.additions + file.additions,
        deletions: total.deletions + file.deletions,
      }),
      { additions: 0, deletions: 0 },
    );
  }, [detail]);

  const diffStats = useMemo(() => {
    if (diff && !diff.binary) return countLineStats(diff.original, diff.modified);
    return { additions: selectedFile?.additions ?? 0, deletions: selectedFile?.deletions ?? 0 };
  }, [diff, selectedFile]);

  const changeMode = (next: DiffMode) => {
    setMode(next);
    writeDiffMode(next);
  };

  const copyCommitHash = () => {
    if (!detail) return;
    void copyText(detail.commit.id);
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
  };

  const focusFileRow = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const container = event.currentTarget.parentElement;
    if (!container) return;
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-commit-file]"));
    const index = rows.indexOf(event.currentTarget);
    if (index < 0) return;
    event.preventDefault();
    rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };

  if (loading) {
    return (
      <div className="commit-root">
        <div className="diff-state">
          <Spinner size={16} />
          <span>{t("git.commitView.loading")}</span>
        </div>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="commit-root">
        <div className="diff-state diff-state--error">
          <CircleAlert size={20} />
          <div className="diff-state__title">{t("git.commitLoadError")}</div>
          {error ? <p className="diff-state__detail">{error}</p> : null}
          <button
            type="button"
            className="lm-btn lm-btn--soft lm-btn--sm"
            onClick={() => setReload((value) => value + 1)}
          >
            {t("common.retry")}
          </button>
        </div>
      </div>
    );
  }

  const commit = detail.commit;
  const body = commit.body.trim();
  const initial = (commit.author.trim()[0] ?? "?").toUpperCase();
  const unchanged =
    Boolean(diff) && !diff!.binary && diff!.original === diff!.modified;

  return (
    <div className="commit-root">
      <header className="commit-head">
        <div className="commit-head__title">
          <h1 className="commit-head__summary">{commit.summary || shortHash(commit.id)}</h1>
          <div className="commit-head__badges">
            <span className="commit-head__count">{t("git.changedFiles", { n: detail.files.length })}</span>
            <span className="commit-stats">
              <span className="commit-stats__add">{t("git.additions", { n: stats.additions })}</span>
              <span className="commit-stats__del">{t("git.deletions", { n: stats.deletions })}</span>
            </span>
          </div>
        </div>
        {body ? <pre className="commit-head__body">{body}</pre> : null}
      </header>

      <div className="commit-body">
        <aside className="commit-side">
          <section className="commit-meta" aria-label={t("git.commitView.summary")}>
            <div className="commit-meta__row">
              <span className="commit-avatar" aria-hidden="true">
                {initial}
              </span>
              <span className="commit-meta__identity">
                <span className="commit-meta__author">{commit.author}</span>
                <span className="commit-meta__email">{commit.email}</span>
              </span>
            </div>
            <div className="commit-meta__row commit-meta__row--muted">
              <Calendar size={13} strokeWidth={1.8} aria-hidden="true" />
              <span title={new Date(normalizeTime(commit.time)).toISOString()}>
                {formatDateTime(normalizeTime(commit.time), language)}
              </span>
              <span className="commit-meta__relative">{formatTime(normalizeTime(commit.time), language)}</span>
            </div>
            <div className="commit-meta__row commit-meta__row--muted">
              <GitCommitHorizontal size={13} strokeWidth={1.8} aria-hidden="true" />
              <span className="commit-meta__parents">
                {commit.parents.length ? commit.parents.map((parent) => parent.slice(0, 7)).join(" · ") : "—"}
              </span>
            </div>
            <div className="commit-meta__hash">
              <Hash size={13} strokeWidth={1.8} aria-hidden="true" />
              <code className="commit-meta__sha" title={commit.id}>
                {commit.id}
              </code>
              <IconButton
                icon={copied ? Check : Copy}
                size="sm"
                label={copied ? t("git.hashCopied") : t("git.copyHash")}
                onClick={copyCommitHash}
              />
            </div>
          </section>

          <section className="commit-files" aria-label={t("git.commitView.changes")}>
            <header className="commit-files__head">
              <span>{t("git.commitView.changes")}</span>
              <span className="commit-files__count">{detail.files.length}</span>
            </header>
            {detail.files.length === 0 ? (
              <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} compact />
            ) : (
              <div className="commit-files__list">
                {detail.files.map((file) => {
                  const active = file.path === selected;
                  return (
                    <button
                      key={file.path + ":" + (file.oldPath ?? "")}
                      type="button"
                      data-commit-file
                      className={"commit-file" + (active ? " is-active" : "")}
                      data-status={file.status}
                      title={file.oldPath ? file.oldPath + " → " + file.path : file.path}
                      onClick={() => setSelected(file.path)}
                      onKeyDown={focusFileRow}
                      aria-pressed={active}
                    >
                      <span className={"commit-file__badge commit-file__badge--" + file.status} aria-hidden="true">
                        {STATUS_LETTER[file.status]}
                      </span>
                      <span className="commit-file__text">
                        <span className="commit-file__name">{fileBase(file.path)}</span>
                        {fileDir(file.path) ? <span className="commit-file__dir">{fileDir(file.path)}</span> : null}
                      </span>
                      <span className="commit-file__stats">
                        {file.binary ? (
                          <Binary size={12} strokeWidth={1.9} aria-label={t("git.binary")} />
                        ) : (
                          <>
                            {file.additions > 0 ? (
                              <span className="commit-file__add">{t("git.additions", { n: file.additions })}</span>
                            ) : null}
                            {file.deletions > 0 ? (
                              <span className="commit-file__del">{t("git.deletions", { n: file.deletions })}</span>
                            ) : null}
                          </>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </aside>

        <section className="commit-diff" aria-label={t("git.tabTitle")}>
          {!selectedFile ? (
            <EmptyState icon={FileDiff} title={t("git.commitView.selectFile")} />
          ) : (
            <>
              <header className="commit-diff__head">
                <span className="diff-badge" data-status={selectedFile.status} aria-hidden="true">
                  {STATUS_LETTER[selectedFile.status]}
                </span>
                <div className="commit-diff__names">
                  <span className="commit-diff__name">{fileBase(selectedFile.path)}</span>
                  {fileDir(selectedFile.path) ? (
                    <span className="commit-diff__dir">{fileDir(selectedFile.path)}</span>
                  ) : null}
                </div>
                <span className="commit-diff__status" data-status={selectedFile.status}>
                  {t(STATUS_LABEL_KEY[selectedFile.status])}
                </span>
                {!selectedFile.binary ? (
                  <span className="commit-stats">
                    <span className="commit-stats__add">{t("git.additions", { n: diffStats.additions })}</span>
                    <span className="commit-stats__del">{t("git.deletions", { n: diffStats.deletions })}</span>
                  </span>
                ) : null}
                <div className="commit-diff__actions">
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
                    onClick={() => setDiffReload((value) => value + 1)}
                    className={diffLoading ? "is-busy" : undefined}
                  />
                </div>
              </header>
              <div className="commit-diff__body">
                {diffLoading ? (
                  <div className="diff-state">
                    <Spinner size={15} />
                    <span>{t("common.loading")}</span>
                  </div>
                ) : diffError ? (
                  <div className="diff-state diff-state--error">
                    <CircleAlert size={18} />
                    <div className="diff-state__title">{t("git.diffLoadError")}</div>
                    <p className="diff-state__detail">{diffError}</p>
                    <button
                      type="button"
                      className="lm-btn lm-btn--soft lm-btn--sm"
                      onClick={() => setDiffReload((value) => value + 1)}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                ) : selectedFile.binary || diff?.binary ? (
                  <EmptyState icon={Binary} title={t("git.diffBinary")} description={selectedFile.path} />
                ) : !diff ? (
                  <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} />
                ) : unchanged ? (
                  <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} description={selectedFile.path} />
                ) : (
                  <DiffSurface
                    original={diff.original}
                    modified={diff.modified}
                    path={selectedFile.path}
                    mode={mode}
                  />
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
