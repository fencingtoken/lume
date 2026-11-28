import { useMemo, useRef, useState } from "react";
import { Binary, ChevronDown, ChevronUp, CircleAlert, Columns2, FileDiff, RefreshCw, Rows2 } from "lucide-react";
import type { GitCommitFile, GitDiff } from "@/types";
import { useT } from "@/i18n";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { LineIcon } from "@/ui/icon";
import { DiffSurface, type DiffNavState, type DiffSideLabels, type DiffSurfaceHandle } from "./DiffSurface";
import { ImageDiffSurface, isImageDiffPath } from "./ImageDiffSurface";
import { countLineStats, fileBase, fileDir, STATUS_LABEL_KEY, STATUS_LETTER, type DiffMode } from "./diffModel";

export interface ChangesetDiffPaneProps {
  /** The selected file of the changeset; null shows the "select a file" state. */
  file: GitCommitFile | null;
  diff: GitDiff | null;
  loading: boolean;
  error: string | null;
  /** Refresh button and the retry of a failed load. */
  onReload: () => void;
  /** Owned by the view: the story layout renders with the same mode. */
  mode: DiffMode;
  onModeChange: (mode: DiffMode) => void;
  /** Names of the two compared sides, shown above the split columns. */
  sideLabels?: DiffSideLabels;
  /**
   * Open on the first change (1/N). A commit shows what it changed, so it
   * lands there; a branch comparison opens at the top of the file (0/N).
   */
  autoFocusFirstChunk?: boolean;
  /** Mark the body with data-range-diff=<path>: the range compare suite reads which file is shown. */
  markRangeDiff?: boolean;
}

/**
 * Right-hand pane of the commit detail and the range comparison: the selected
 * file's header (status, rename source, line stats, change navigation, split
 * or unified, refresh) and its diff, image diff or empty state.
 */
export function ChangesetDiffPane({
  file,
  diff,
  loading,
  error,
  onReload,
  mode,
  onModeChange,
  sideLabels,
  autoFocusFirstChunk = false,
  markRangeDiff = false,
}: ChangesetDiffPaneProps) {
  const t = useT();
  const surfaceRef = useRef<DiffSurfaceHandle>(null);
  const [nav, setNav] = useState<DiffNavState>({ index: -1, count: 0 });
  const hasChanges = nav.count > 0;
  const diffStats = useMemo(() => {
    if (diff && !diff.binary) return countLineStats(diff.original, diff.modified);
    return { additions: file?.additions ?? 0, deletions: file?.deletions ?? 0 };
  }, [diff, file]);

  if (!file) {
    return (
      <section className="commit-diff" aria-label={t("git.tabTitle")}>
        <EmptyState icon={FileDiff} title={t("git.commitView.selectFile")} />
      </section>
    );
  }

  // Same text on both sides (a pure rename or a mode change): nothing to
  // review line by line; the header still names the rename source.
  const unchanged = Boolean(diff) && !diff!.binary && diff!.original === diff!.modified;
  const navText = t("git.changeCount", { current: Math.max(0, nav.index + 1), total: nav.count });

  return (
    <section className="commit-diff" aria-label={t("git.tabTitle")}>
      <header className="commit-diff__head">
        <span className="diff-badge" data-status={file.status} aria-hidden="true">
          {STATUS_LETTER[file.status]}
        </span>
        <div className="commit-diff__names">
          <span className="commit-diff__name">{fileBase(file.path)}</span>
          {file.oldPath ? (
            <span className="commit-diff__dir">← {file.oldPath}</span>
          ) : fileDir(file.path) ? (
            <span className="commit-diff__dir">{fileDir(file.path)}</span>
          ) : null}
        </div>
        <span className="commit-diff__status" data-status={file.status}>
          {t(STATUS_LABEL_KEY[file.status])}
        </span>
        {!file.binary ? (
          <span className="commit-stats">
            <span className="commit-stats__add">{t("git.additions", { n: diffStats.additions })}</span>
            <span className="commit-stats__del">{t("git.deletions", { n: diffStats.deletions })}</span>
          </span>
        ) : null}
        <div className="commit-diff__actions">
          <div className="diff-nav" role="group" aria-label={navText}>
            <IconButton
              icon={ChevronUp}
              size="sm"
              label={t("git.prevChange")}
              onClick={() => surfaceRef.current?.prevChange()}
              disabled={!hasChanges || nav.index <= 0}
            />
            <span className="diff-nav__count" aria-live="polite">
              {navText}
            </span>
            <IconButton
              icon={ChevronDown}
              size="sm"
              label={t("git.nextChange")}
              onClick={() => surfaceRef.current?.nextChange()}
              disabled={!hasChanges || nav.index >= nav.count - 1}
            />
          </div>
          <Segmented
            size="sm"
            value={mode}
            onChange={onModeChange}
            options={[
              { value: "split", label: t("git.diffSplit"), icon: Columns2 },
              { value: "unified", label: t("git.diffUnified"), icon: Rows2 },
            ]}
          />
          <IconButton
            icon={RefreshCw}
            size="sm"
            label={t("common.refresh")}
            onClick={onReload}
            className={loading ? "is-busy" : undefined}
          />
        </div>
      </header>
      <div className="commit-diff__body" data-range-diff={markRangeDiff ? file.path : undefined}>
        {loading ? (
          <div className="diff-state">
            <Spinner size={15} />
            <span>{t("common.loading")}</span>
          </div>
        ) : error ? (
          <div className="diff-state diff-state--error">
            <LineIcon icon={CircleAlert} size={20} />
            <div className="diff-state__title">{t("git.diffLoadError")}</div>
            <p className="diff-state__detail">{error}</p>
            <button type="button" className="lm-btn lm-btn--soft lm-btn--sm" onClick={onReload}>
              {t("common.retry")}
            </button>
          </div>
        ) : diff && (diff.originalImage || diff.modifiedImage) && (file.binary || diff.binary || isImageDiffPath(file.path)) ? (
          <ImageDiffSurface originalSrc={diff.originalImage} modifiedSrc={diff.modifiedImage} alt={fileBase(file.path)} />
        ) : file.binary || diff?.binary ? (
          <EmptyState icon={Binary} title={t("git.diffBinary")} description={file.path} />
        ) : !diff || unchanged ? (
          <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} description={file.path} />
        ) : (
          <DiffSurface
            ref={surfaceRef}
            original={diff.original}
            modified={diff.modified}
            path={file.path}
            mode={mode}
            sideLabels={sideLabels}
            autoFocusFirstChunk={autoFocusFirstChunk}
            onNavChange={setNav}
          />
        )}
      </div>
    </section>
  );
}
