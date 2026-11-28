import { memo, useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import {
  Binary,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  ExternalLink,
  FileDiff,
  FileText,
} from "lucide-react";
import type { GitDiff, GitFileStatus } from "@/types";
import { useT } from "@/i18n";
import { useAppStore } from "@/store/appStore";
import { EmptyState } from "@/ui/EmptyState";
import { FileTypeIcon } from "@/ui/FileTypeIcon";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { LineIcon } from "@/ui/icon";
import { DiffSurface } from "./DiffSurface";
import { ImageDiffSurface, isImageDiffPath } from "./ImageDiffSurface";
import { countLineStats, fileBase, fileDir, STATUS_LETTER, type DiffMode } from "./diffModel";
import "./styles/story-diff.css";

export interface StoryFileItem {
  key: string;
  relPath: string;
  oldPath?: string | null;
  absolutePath?: string;
  status: GitFileStatus;
  additions?: number;
  deletions?: number;
  binary?: boolean;
  viewed?: boolean;
}

interface StoryCardProps {
  item: StoryFileItem;
  mode: DiffMode;
  workspaceId: string;
  scrollerRoot: HTMLElement | null;
  forceCollapsed: boolean | null;
  forceEpoch: number;
  loadDiff: (item: StoryFileItem) => Promise<GitDiff>;
  onToggleViewed?: (item: StoryFileItem) => void;
  onOpenSingleDiff?: (item: StoryFileItem) => void;
}

const LARGE_DIFF_LINES = 500;

const StoryCard = memo(function StoryCard({
  item,
  mode,
  workspaceId,
  scrollerRoot,
  forceCollapsed,
  forceEpoch,
  loadDiff,
  onToggleViewed,
  onOpenSingleDiff,
}: StoryCardProps) {
  const t = useT();
  const cardRef = useRef<HTMLElement | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(() => Boolean(item.viewed));
  const [near, setNear] = useState(false);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [largeAutoFolded, setLargeAutoFolded] = useState(false);
  const prevViewedRef = useRef(item.viewed);

  useEffect(() => {
    if (prevViewedRef.current !== item.viewed) {
      prevViewedRef.current = item.viewed;
      if (item.viewed) setCollapsed(true);
    }
  }, [item.viewed]);

  useEffect(() => {
    if (forceEpoch === 0 || forceCollapsed === null) return;
    setCollapsed(forceCollapsed);
    if (!forceCollapsed) setLargeAutoFolded(false);
  }, [forceCollapsed, forceEpoch]);

  useEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setNear(true);
        }
      },
      { root: scrollerRoot, rootMargin: "700px 0px 700px 0px", threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [scrollerRoot]);

  useEffect(() => {
    if (!near || collapsed || diff || loading) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    loadDiff(item)
      .then((loaded) => {
        if (cancelled) return;
        setDiff(loaded);
        if (!loaded.binary) {
          const totalLines =
            loaded.original.split("\n").length + loaded.modified.split("\n").length;
          if (totalLines > LARGE_DIFF_LINES && forceEpoch === 0) {
            setLargeAutoFolded(true);
          }
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [near, collapsed, diff, loading, item, loadDiff, forceEpoch]);

  const stats =
    diff && !diff.binary
      ? countLineStats(diff.original, diff.modified)
      : item.additions !== undefined && item.deletions !== undefined
        ? { additions: item.additions, deletions: item.deletions }
        : null;

  const base = fileBase(item.relPath);
  const dir = fileDir(item.relPath);
  const showFoldNote = !collapsed && largeAutoFolded;

  return (
    <article
      ref={cardRef}
      className={clsx(
        "story-card",
        (collapsed || showFoldNote) && "is-collapsed",
        item.viewed && "is-viewed",
      )}
      data-story-file={item.relPath}
    >
      <header className="story-card__head">
        <button
          type="button"
          className="story-card__toggle"
          aria-expanded={!collapsed && !showFoldNote}
          onClick={() => {
            if (showFoldNote) {
              setLargeAutoFolded(false);
            } else {
              setCollapsed((v) => !v);
            }
          }}
        >
          <LineIcon icon={collapsed || showFoldNote ? ChevronRight : ChevronDown} size={14} />
          <FileTypeIcon name={base} size={14} />
          <span className="story-card__name">{base}</span>
          {item.oldPath ? (
            <span className="story-card__dir">← {item.oldPath}</span>
          ) : dir ? (
            <span className="story-card__dir">{dir}</span>
          ) : null}
        </button>

        {stats ? (
          <span className="story-card__stats">
            {stats.additions > 0 ? (
              <span className="commit-stats__add">{t("git.additions", { n: stats.additions })}</span>
            ) : null}
            {stats.deletions > 0 ? (
              <span className="commit-stats__del">{t("git.deletions", { n: stats.deletions })}</span>
            ) : null}
          </span>
        ) : null}

        <span className="diff-badge" data-status={item.status} aria-hidden="true">
          {STATUS_LETTER[item.status]}
        </span>

        {onToggleViewed ? (
          <IconButton
            icon={item.viewed ? CircleCheck : Circle}
            size="sm"
            className={item.viewed ? "diff-review__toggle is-viewed" : undefined}
            label={item.viewed ? t("git.review.unmarkViewed") : t("git.review.markViewed")}
            tip={item.viewed ? t("git.review.unmarkViewed") : t("git.review.markViewed")}
            onClick={() => onToggleViewed(item)}
          />
        ) : null}

        {item.absolutePath && item.status !== "deleted" ? (
          <IconButton
            icon={FileText}
            size="sm"
            label={t("git.openFile")}
            tip={t("git.openFile")}
            onClick={() =>
              useAppStore.getState().openFile(item.absolutePath!, {
                workspaceId,
                preview: false,
              })
            }
          />
        ) : null}

        {onOpenSingleDiff ? (
          <IconButton
            icon={ExternalLink}
            size="sm"
            label={t("git.openDiff")}
            tip={t("git.openDiff")}
            onClick={() => onOpenSingleDiff(item)}
          />
        ) : null}
      </header>

      {collapsed ? null : showFoldNote && diff ? (
        <div className="story-card__folded-note">
          <span>
            {t("git.story.largeCollapsed", {
              n: diff.original.split("\n").length + diff.modified.split("\n").length,
            })}
          </span>
          <button
            type="button"
            className="lm-btn lm-btn--soft lm-btn--sm"
            onClick={() => setLargeAutoFolded(false)}
          >
            {t("git.story.expand")}
          </button>
        </div>
      ) : (
        <div className="story-card__body">
          {loading || !diff ? (
            error ? (
              <div className="diff-state diff-state--error" style={{ padding: "18px" }}>
                <LineIcon icon={CircleAlert} size={16} />
                <span>{error}</span>
              </div>
            ) : (
              <div className="diff-state" style={{ padding: "18px" }}>
                <Spinner size={14} />
                <span>{t("common.loading")}</span>
              </div>
            )
          ) : (diff.originalImage || diff.modifiedImage) && (diff.binary || isImageDiffPath(item.relPath)) ? (
            <ImageDiffSurface
              originalSrc={diff.originalImage}
              modifiedSrc={diff.modifiedImage}
              alt={base}
            />
          ) : diff.binary ? (
            <EmptyState compact icon={Binary} title={t("git.diffBinary")} description={base} />
          ) : diff.original === diff.modified ? (
            <EmptyState compact icon={FileDiff} title={t("git.diffNoChanges")} description={base} />
          ) : (
            <DiffSurface
              original={diff.original}
              modified={diff.modified}
              path={item.absolutePath || item.relPath}
              mode={mode}
            />
          )}
        </div>
      )}
    </article>
  );
});

export interface StoryDiffListProps {
  items: StoryFileItem[];
  mode: DiffMode;
  workspaceId: string;
  forceCollapsed?: boolean | null;
  forceEpoch?: number;
  loadDiff: (item: StoryFileItem) => Promise<GitDiff>;
  onToggleViewed?: (item: StoryFileItem) => void;
  onOpenSingleDiff?: (item: StoryFileItem) => void;
}

export function StoryDiffList({
  items,
  mode,
  workspaceId,
  forceCollapsed = null,
  forceEpoch = 0,
  loadDiff,
  onToggleViewed,
  onOpenSingleDiff,
}: StoryDiffListProps) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const scrollerCallback = useCallback((node: HTMLDivElement | null) => setScroller(node), []);

  return (
    <div ref={scrollerCallback} className="story-diff__scroller" data-story-list="">
      {items.map((item) => (
        <StoryCard
          key={item.key}
          item={item}
          mode={mode}
          workspaceId={workspaceId}
          scrollerRoot={scroller}
          forceCollapsed={forceCollapsed}
          forceEpoch={forceEpoch}
          loadDiff={loadDiff}
          onToggleViewed={onToggleViewed}
          onOpenSingleDiff={onOpenSingleDiff}
        />
      ))}
    </div>
  );
}
