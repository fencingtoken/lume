import { memo, useMemo } from "react";
import { ArrowRight, CircleCheck, PencilLine } from "lucide-react";
import type { GitStatusEntry } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { reviewFiles, reviewProgress } from "@/store/slices/review";
import { IconButton } from "@/ui/IconButton";
import { LineIcon } from "@/ui/icon";

/**
 * Review progress of one root above its Changes sections: "Viewed 12/40",
 * files changed after they were viewed, Clear viewed, and the finished state
 * that points at the commit box. Counts are per root (multi-root groups show
 * one bar per root).
 */
export const ReviewBar = memo(function ReviewBar({
  rootPath,
  statuses,
  onWriteCommit,
}: {
  rootPath: string;
  statuses: GitStatusEntry[];
  onWriteCommit: () => void;
}) {
  const t = useT();
  const marks = useAppStore((state) => state.reviewMarks[rootPath]);
  const stale = useAppStore((state) => state.reviewStale[rootPath]);
  const clearReviewed = useAppStore((state) => state.clearReviewed);
  const reviewStep = useAppStore((state) => state.reviewStep);
  const files = useMemo(() => reviewFiles(statuses), [statuses]);
  const progress = useMemo(() => reviewProgress(files, marks, stale), [files, marks, stale]);
  if (progress.total === 0) return null;
  const done = progress.viewed === progress.total;
  return (
    <div
      className="git-review-bar"
      data-review-bar
      data-root={rootPath}
      data-viewed={progress.viewed}
      data-total={progress.total}
      data-done={done ? "true" : "false"}
    >
      <div className="git-review-bar__row">
        {done ? (
          <span className="git-review-bar__done" role="status">
            <LineIcon icon={CircleCheck} size={12} aria-hidden="true" />
            {t("git.review.done")}
          </span>
        ) : (
          <span
            className="git-review-bar__progress"
            title={t("git.review.progressTitle", { viewed: progress.viewed, total: progress.total })}
          >
            {t("git.review.progress", { viewed: progress.viewed, total: progress.total })}
          </span>
        )}
        {progress.stale > 0 ? (
          <span className="git-review-bar__stale" data-review-stale-count={progress.stale}>
            {t("git.review.changedCount", { n: progress.stale })}
          </span>
        ) : null}
        <span className="git-review-bar__spacer" />
        {done ? (
          <button type="button" className="git-review-bar__action" data-action="review-commit" onClick={onWriteCommit}>
            <LineIcon icon={PencilLine} size={12} aria-hidden="true" />
            {t("git.review.doneAction")}
          </button>
        ) : (
          <IconButton
            icon={ArrowRight}
            size="sm"
            label={t("shortcut.reviewNext") + " · ⌥]"}
            data-action="review-next"
            onClick={() => void reviewStep(1, { onlyUnviewed: true })}
          />
        )}
        {progress.viewed > 0 || progress.stale > 0 ? (
          <button
            type="button"
            className="git-review-bar__action"
            data-action="review-clear"
            onClick={() => clearReviewed(rootPath)}
          >
            {t("git.review.clear")}
          </button>
        ) : null}
      </div>
    </div>
  );
});
