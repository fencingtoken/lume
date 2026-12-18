import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  CircleAlert,
  FileDiff,
  GitPullRequestArrow,
  RefreshCw,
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
import { ChangesetDiffPane } from "./ChangesetDiffPane";
import { CommitBody } from "./CommitBody";
import type { DiffSideLabels } from "./DiffSurface";
import { StoryDiffList, type StoryFileItem } from "./StoryDiffList";
import { gitErrorText } from "./gitErrors";
import { readDiffMode, writeDiffMode, type DiffMode } from "./diffModel";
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
  // Bumped whenever a range fetch lands, so story cards re-read their diffs
  // after a mode switch or a refresh instead of keeping the first one.
  const [rangeVersion, setRangeVersion] = useState(0);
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

  useEffect(() => {
    if (!rootPath || !base || !head) return;
    let cancelled = false;
    setLoading(true);
    setProblem(null);
    api
      .gitDiffRange(rootPath, base, head, rangeMode)
      .then((next) => {
        if (!cancelled) {
          setRange(next);
          setRangeVersion((value) => value + 1);
        }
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

  const sinceFork = rangeMode === "mergeBase";
  // Since the fork, the old side is the merge base, not the base branch's tip:
  // label it with its short id so it is not mistaken for base as it is now.
  const forkId = range.mergeBase?.slice(0, 7) ?? range.base.shortId;
  const sideLabels: DiffSideLabels = {
    original: sinceFork ? forkId : labels.base,
    originalTitle: sinceFork
      ? t("git.diff.sideForkTitle", { id: forkId, base: labels.base })
      : t("git.diff.sideRevTitle", { rev: labels.base, id: range.base.shortId }),
    modified: range.head.worktree ? t("git.diff.sideWorktree") : labels.head,
    modifiedTitle: range.head.worktree
      ? t("git.diff.sideWorktreeTitle")
      : t("git.diff.sideRevTitle", { rev: labels.head, id: range.head.shortId }),
  };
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
          // Only the landed range bumps this: a mode switch that is still
          // loading keeps the cards on the old diffs until the new range and
          // its files arrive, then reloads each card once with the new mode.
          revision={String(rangeVersion)}
          loadDiff={loadRangeStoryDiff}
        />
      ) : (
        <CommitBody
          side={<CommitFilesSection files={range.files} selected={selected} onSelect={setSelected} />}
        >
          <ChangesetDiffPane
            file={selectedFile}
            diff={diff}
            loading={diffLoading}
            error={diffError}
            onReload={() => setDiffReload((value) => value + 1)}
            mode={mode}
            onModeChange={changeMode}
            sideLabels={sideLabels}
            markRangeDiff
          />
        </CommitBody>
      )}
    </div>
  );
}
