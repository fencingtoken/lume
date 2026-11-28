import { memo, useMemo } from "react";
import { CircleCheck, PencilLine } from "lucide-react";
import type { GitStatusEntry } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { reviewFiles, reviewProgress } from "@/store/slices/review";
import { LineIcon } from "@/ui/icon";
import { shortcut } from "@/lib/platform";

/**
 * Review progress of one root above its Changes sections: "Viewed 12/40" with
 * a thin progress track, files changed after they were viewed, "Continue
 * review" (next unviewed file), Clear viewed, and the finished state that
 * points at the commit box. Counts are per root (multi-root groups show one
 * bar per root).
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
  const progressTitle = t("git.review.progressTitle", { viewed: progress.viewed, total: progress.total });
  // The accessible name starts with the visible text (label in name).
  const continueLabel = t("git.review.continue") + " — " + t("shortcut.reviewNext");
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
          <span className="git-review-bar__progress" title={progressTitle}>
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
          // A named action: the bare arrow read as "expand" or "go to the
          // commit box" rather than "open the next file not viewed yet".
          <button
            type="button"
            className="git-review-bar__action git-review-bar__continue"
            data-action="review-next"
            aria-label={continueLabel}
            aria-keyshortcuts="Alt+BracketRight"
            title={continueLabel + " · " + shortcut("alt+]")}
            onClick={() => void reviewStep(1, { onlyUnviewed: true })}
          >
            {t("git.review.continue")}
          </button>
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
      {/* Its own 3px line under the row: inside the row it squeezed to a
          sliver next to the English labels in a narrow sidebar. */}
      <div
        className="git-review-bar__track"
        role="progressbar"
        aria-label={progressTitle}
        aria-valuemin={0}
        aria-valuemax={progress.total}
        aria-valuenow={progress.viewed}
      >
        <span
          className="git-review-bar__fill"
          style={{ transform: "scaleX(" + progress.viewed / progress.total + ")" }}
        />
      </div>
    </div>
  );
});
