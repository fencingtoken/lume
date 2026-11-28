import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Binary,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Columns2,
  FileDiff,
  GitPullRequestArrow,
  RefreshCw,
  Rows2,
  ScrollText,
  X,
} from "lucide-react";
import type { GitDiff, GitRangeDiff, GitRangeMode, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { rangeProblem, swappedRange, type RangeProblem } from "@/lib/gitRange";
import { useAppStore } from "@/store/appStore";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { LineIcon } from "@/ui/icon";
import { CommitFilesSection } from "./CommitView";
import { DiffSurface, type DiffNavState, type DiffSurfaceHandle } from "./DiffSurface";
import { ImageDiffSurface, isImageDiffPath } from "./ImageDiffSurface";
import { StoryDiffList, type StoryFileItem } from "./StoryDiffList";
import { gitErrorText } from "./gitErrors";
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
import "./styles/compare.css";

/**
 * Branch / commit range comparison: "what head changed relative to base".
 * Left: the changed files (tree or flat, the commit view's list); right: one
 * file's diff. Read-only. See docs/GIT.md "Range comparison".
 */
export function CompareView({ tab }: ViewerProps) {
  const t = useT();
  const closeTab = useAppStore((state) => state.closeTab);
  const openRangeCompare = useAppStore((state) => state.openRangeCompare);
  const target = tab.target.kind === "git-range" ? tab.target : null;
  const rootPath = target?.rootPath ?? "";
  const base = target?.base ?? "";
  const head = target?.head ?? "";
  const labels = { base: target?.baseLabel ?? base, head: target?.headLabel ?? head };

  // The tab opens in its saved mode; switching here does not re-key the tab.
  const [rangeMode, setRangeMode] = useState<GitRangeMode>(target?.mode ?? "mergeBase");
  const [range, setRange] = useState<GitRangeDiff | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<RangeProblem | null>(null);
  const [reload, setReload] = useState(0);

  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffReload, setDiffReload] = useState(0);

  const [mode, setMode] = useState<DiffMode>(readDiffMode);
  const [layout, setLayout] = useState<"single" | "story">("single");
  const surfaceRef = useRef<DiffSurfaceHandle>(null);
  const [nav, setNav] = useState<DiffNavState>({ index: -1, count: 0 });

  useEffect(() => {
    if (!rootPath || !base || !head) return;
    let cancelled = false;
    setLoading(true);
    setProblem(null);
    api
      .gitDiffRange(rootPath, base, head, rangeMode)
      .then((next) => {
        if (!cancelled) setRange(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setRange(null);
        setProblem(rangeProblem(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rootPath, base, head, rangeMode, reload]);

  useEffect(() => {
    if (!range) return;
    setSelected((current) =>
      current && range.files.some((file) => file.path === current) ? current : range.files[0]?.path ?? null,
    );
  }, [range]);

  useEffect(() => {
    if (!range || !selected || !range.files.some((file) => file.path === selected)) {
      setDiff(null);
      setDiffLoading(false);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    api
      .gitDiffRangeFile(rootPath, base, head, rangeMode, selected)
      .then((next) => {
        if (!cancelled) setDiff(next);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setDiff(null);
        setDiffError(gitErrorText(reason, t));
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, selected, rootPath, base, head, rangeMode, diffReload, t]);

  const storyItems = useMemo<StoryFileItem[]>(
    () =>
      (range?.files ?? []).map((f) => ({
        key: f.path,
        relPath: f.path,
        oldPath: f.oldPath,
        absolutePath: range?.head.worktree ? rootPath.replace(/\/+$/, "") + "/" + f.path : undefined,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        binary: f.binary,
      })),
    [range, rootPath],
  );
  const loadRangeStoryDiff = (item: StoryFileItem) =>
    api.gitDiffRangeFile(rootPath, base, head, rangeMode, item.relPath);

  const selectedFile = range?.files.find((file) => file.path === selected) ?? null;
  const diffStats = useMemo(() => {
    if (diff && !diff.binary) return countLineStats(diff.original, diff.modified);
    return { additions: selectedFile?.additions ?? 0, deletions: selectedFile?.deletions ?? 0 };
  }, [diff, selectedFile]);

  const changeMode = (next: DiffMode) => {
    setMode(next);
    writeDiffMode(next);
  };

  const swapped = target ? swappedRange(target) : null;
  const swap = () => {
    if (!swapped) return;
    openRangeCompare({ ...swapped, mode: rangeMode, workspaceId: tab.workspaceId });
  };
  const close = () => void closeTab(tab.id);

  if (!target) return null;

  if (loading && !range) {
    return (
      <div className="commit-root range-root">
        <div className="diff-state">
          <Spinner size={16} />
          <span>{t("git.range.loading")}</span>
        </div>
      </div>
    );
  }

  if (problem || !range) {
    const closeButton = (
      <button type="button" className="lm-btn lm-btn--soft lm-btn--sm" data-range-close onClick={close}>
        <LineIcon icon={X} size={14} />
        {t("git.range.closeTab")}
      </button>
    );
    const retryButton = (
      <button
        type="button"
        className="lm-btn lm-btn--soft lm-btn--sm"
        onClick={() => setReload((value) => value + 1)}
      >
        {t("common.retry")}
      </button>
    );
    let title = t("git.range.loadError");
    let detail: string | null = null;
    let actions = (
      <>
        {retryButton}
        {closeButton}
      </>
    );
    if (problem?.kind === "rev") {
      title = t("git.range.revMissing", { rev: problem.rev });
      detail = t("git.range.revMissingHint");
    } else if (problem?.kind === "noBase") {
      title = t("git.range.noBase");
      detail = t("git.range.noBaseHint");
      actions = (
        <>
          <button
            type="button"
            className="lm-btn lm-btn--primary lm-btn--sm"
            data-range-direct
            onClick={() => setRangeMode("direct")}
          >
            {t("git.range.useDirect")}
          </button>
          {closeButton}
        </>
      );
    } else if (problem?.kind === "other") {
      detail = gitErrorText(problem.error, t);
    }
    return (
      <div className="commit-root range-root">
        <div className="diff-state diff-state--error" data-range-problem={problem?.kind ?? "other"}>
          <LineIcon icon={CircleAlert} size={20} />
          <div className="diff-state__title">{title}</div>
          {detail ? <p className="diff-state__detail">{detail}</p> : null}
          <div className="range-state__actions">{actions}</div>
        </div>
      </div>
    );
  }

  const unchanged = Boolean(diff) && !diff!.binary && diff!.original === diff!.modified && !diff!.oldPath;
  const sinceFork = rangeMode === "mergeBase";
  const hasUntracked = range.head.worktree && range.files.some((file) => file.status === "added");

  return (
    <div className="commit-root range-root" data-range-mode={rangeMode}>
      <header className="commit-head range-head">
        <div className="commit-head__title">
          <h1 className="commit-head__summary range-head__title">
            <LineIcon icon={GitPullRequestArrow} size={16} aria-hidden="true" />
            <span>{t("git.range.title", { head: labels.head, base: labels.base })}</span>
          </h1>
          <div className="commit-head__badges">
            <span className="commit-head__count" data-range-count={range.totalFiles}>
              {t("git.changedFiles", { n: range.totalFiles })}
            </span>
            <span className="commit-stats">
              <span className="commit-stats__add">{t("git.additions", { n: range.additions })}</span>
              <span className="commit-stats__del">{t("git.deletions", { n: range.deletions })}</span>
            </span>
            <div className="commit-head__actions">
              <Segmented
                size="sm"
                value={layout}
                onChange={setLayout}
                options={[
                  { value: "single", label: t("git.story.singleView"), icon: FileDiff },
                  { value: "story", label: t("git.story.storyView"), icon: ScrollText },
                ]}
              />
              <IconButton
                icon={ArrowLeftRight}
                size="sm"
                label={t("git.range.swap")}
                onClick={swap}
                disabled={!swapped}
                data-range-swap
              />
              <IconButton
                icon={RefreshCw}
                size="sm"
                label={t("common.refresh")}
                onClick={() => setReload((value) => value + 1)}
                className={loading ? "is-busy" : undefined}
              />
            </div>
          </div>
        </div>
        <div className="range-head__meta">
          <Segmented
            size="sm"
            value={rangeMode}
            onChange={(next) => setRangeMode(next)}
            options={[
              { value: "mergeBase", label: t("git.range.modeMergeBase") },
              { value: "direct", label: t("git.range.modeDirect") },
            ]}
          />
          <span className="range-head__hint">
            {sinceFork
              ? t("git.range.modeMergeBaseHint", { head: labels.head, base: labels.base })
              : t("git.range.modeDirectHint", { head: labels.head, base: labels.base })}
          </span>
          {range.ahead > 0 || range.behind > 0 ? (
            <span className="range-head__counts" data-range-ahead={range.ahead} data-range-behind={range.behind}>
              {t("git.range.aheadBehind", {
                head: range.head.worktree ? "HEAD" : labels.head,
                ahead: range.ahead,
                behind: range.behind,
              })}
            </span>
          ) : null}
        </div>
        {range.truncated ? (
          <p className="range-head__notice" role="note" data-range-truncated>
            {t("git.range.truncated", { shown: range.files.length, total: range.totalFiles })}
          </p>
        ) : null}
        {hasUntracked ? <p className="range-head__notice">{t("git.range.untrackedNote")}</p> : null}
      </header>

      {range.files.length === 0 ? (
        <div className="range-empty" data-range-empty>
          <EmptyState icon={FileDiff} title={t("git.range.same")} />
        </div>
      ) : layout === "story" ? (
        <StoryDiffList
          items={storyItems}
          mode={mode}
          workspaceId={tab.workspaceId}
          loadDiff={loadRangeStoryDiff}
        />
      ) : (
        <div className="commit-body">
          <aside className="commit-side">
            <CommitFilesSection files={range.files} selected={selected} onSelect={setSelected} />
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
                    {selectedFile.oldPath ? (
                      <span className="commit-diff__dir">← {selectedFile.oldPath}</span>
                    ) : fileDir(selectedFile.path) ? (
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
                    <div className="diff-nav" role="group">
                      <IconButton
                        icon={ChevronUp}
                        size="sm"
                        label={t("git.prevChange")}
                        onClick={() => surfaceRef.current?.prevChange()}
                        disabled={nav.count === 0 || nav.index <= 0}
                      />
                      <span className="diff-nav__count" aria-live="polite">
                        {t("git.changeCount", { current: Math.max(0, nav.index + 1), total: nav.count })}
                      </span>
                      <IconButton
                        icon={ChevronDown}
                        size="sm"
                        label={t("git.nextChange")}
                        onClick={() => surfaceRef.current?.nextChange()}
                        disabled={nav.count === 0 || nav.index >= nav.count - 1}
                      />
                    </div>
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
                <div className="commit-diff__body" data-range-diff={selectedFile.path}>
                  {diffLoading ? (
                    <div className="diff-state">
                      <Spinner size={15} />
                      <span>{t("common.loading")}</span>
                    </div>
                  ) : diffError ? (
                    <div className="diff-state diff-state--error">
                      <LineIcon icon={CircleAlert} size={20} />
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
                  ) : diff && (diff.originalImage || diff.modifiedImage) && (selectedFile.binary || diff.binary || isImageDiffPath(selectedFile.path)) ? (
                    <ImageDiffSurface
                      originalSrc={diff.originalImage}
                      modifiedSrc={diff.modifiedImage}
                      alt={fileBase(selectedFile.path)}
                    />
                  ) : selectedFile.binary || diff?.binary ? (
                    <EmptyState icon={Binary} title={t("git.diffBinary")} description={selectedFile.path} />
                  ) : !diff || unchanged ? (
                    <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} description={selectedFile.path} />
                  ) : (
                    <DiffSurface
                      ref={surfaceRef}
                      original={diff.original}
                      modified={diff.modified}
                      path={selectedFile.path}
                      mode={mode}
                      onNavChange={setNav}
                    />
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
