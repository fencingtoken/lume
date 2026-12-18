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
  /** Changes whenever the revision/mode behind a card's diff changes. */
  revision: string;
  loadDiff: (item: StoryFileItem) => Promise<GitDiff>;
  onToggleViewed?: (item: StoryFileItem) => void;
  onOpenSingleDiff?: (item: StoryFileItem) => void;
}

const LARGE_DIFF_LINES = 500;

// A card mounts its diff once it comes within MOUNT_MARGIN of the scroller's
// viewport and gives the editor back once it is further than RECYCLE_MARGIN,
// so a long commit keeps a bounded number of CodeMirror views alive instead of
// one per file scrolled past. The gap between the two avoids thrashing.
const MOUNT_MARGIN = "700px 0px 700px 0px";
const RECYCLE_MARGIN = "2000px 0px 2000px 0px";

/** What a recycled card body leaves behind so it can come back unchanged. */
interface ParkedBody {
  /** Laid-out height of the body; the placeholder keeps exactly this. */
  height: number;
  mode: DiffMode;
  /** [scrollTop, scrollLeft] of the body and its editor scrollers, in DOM order. */
  scroll: Array<[number, number]>;
}

function scrollTargets(body: HTMLElement): HTMLElement[] {
  return [body, ...body.querySelectorAll<HTMLElement>(".cm-mergeView, .cm-scroller")];
}

function readScroll(body: HTMLElement): Array<[number, number]> {
  return scrollTargets(body).map((node) => [node.scrollTop, node.scrollLeft]);
}

function restoreScroll(body: HTMLElement, saved: Array<[number, number]>): void {
  const targets = scrollTargets(body);
  if (targets.length !== saved.length) return;
  targets.forEach((node, index) => {
    const [top, left] = saved[index];
    if (top) node.scrollTop = top;
    if (left) node.scrollLeft = left;
  });
}

/**
 * State that lives only in the editor DOM and would be lost by unmounting:
 * focus (including the find field), an open search panel or highlighted
 * matches, a text selection, or a split drag in progress.
 */
function holdsUserState(body: HTMLElement): boolean {
  const active = document.activeElement;
  if (active && body.contains(active)) return true;
  if (body.querySelector(".cm-search, .cm-searchMatch, .cm-selectionBackground, .diff-surface.is-resizing")) {
    return true;
  }
  const selection = window.getSelection();
  return Boolean(
    selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(body),
  );
}

/** True once a remounted body has rebuilt its content and reached its real height. */
function bodySettled(body: HTMLElement): boolean {
  if (body.querySelector(".diff-state:not(.diff-state--error), .diff-surface__state:not(.diff-surface__state--error)")) {
    return false;
  }
  const surface = body.querySelector(".diff-surface");
  if (surface && !surface.querySelector(".cm-editor") && !surface.querySelector(".diff-surface__state--error")) {
    return false;
  }
  return [...body.querySelectorAll("img")].every((img) => img.complete);
}

const StoryCard = memo(function StoryCard({
  item,
  mode,
  workspaceId,
  scrollerRoot,
  forceCollapsed,
  forceEpoch,
  revision,
  loadDiff,
  onToggleViewed,
  onOpenSingleDiff,
}: StoryCardProps) {
  const t = useT();
  const cardRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(() => Boolean(item.viewed));
  // live: the body renders its diff. It turns false again once the card is
  // far off screen; the loaded diff text stays, so coming back needs no IPC.
  const [live, setLive] = useState(false);
  // Set while recycled (the placeholder's height) and while a remounted body
  // is rebuilding (held at that height so content above the viewport does not
  // shift when scrolling back up).
  const [parked, setParked] = useState<ParkedBody | null>(null);
  const liveRef = useRef(live);
  liveRef.current = live;
  const parkedRef = useRef(parked);
  parkedRef.current = parked;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // The loaded diff remembers the revision it was read for. A new range mode
  // or refreshed revision therefore reads as "not loaded yet" without a frame
  // of the previous diff under the new header, and the load effect below runs
  // again for the new revision.
  const [loaded, setLoaded] = useState<{ revision: string; diff: GitDiff } | null>(null);
  const diff = loaded && loaded.revision === revision ? loaded.diff : null;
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

  /** Unmounts the body if nothing in it would be lost; false means try again later. */
  const recycle = useCallback((): boolean => {
    if (!liveRef.current) return true;
    const body = bodyRef.current;
    if (body && holdsUserState(body)) return false;
    // A body still held from the previous park has not settled: keep that
    // measurement rather than the hold.
    if (body && !parkedRef.current) {
      setParked({ height: body.getBoundingClientRect().height, mode: modeRef.current, scroll: readScroll(body) });
    }
    setLive(false);
    return true;
  }, []);

  useEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    const scrollTarget: HTMLElement | Window = scrollerRoot ?? window;
    // A far card that still holds focus or a selection is retried on scroll,
    // so it is let go once the user moves on.
    let retry: (() => void) | null = null;
    const stopRetry = () => {
      if (!retry) return;
      scrollTarget.removeEventListener("scroll", retry);
      retry = null;
    };
    const mountObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          stopRetry();
          setLive(true);
        }
      },
      { root: scrollerRoot, rootMargin: MOUNT_MARGIN, threshold: 0 },
    );
    const recycleObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            stopRetry();
          } else if (!recycle() && !retry) {
            const attempt = () => {
              if (recycle()) stopRetry();
            };
            retry = attempt;
            scrollTarget.addEventListener("scroll", attempt, { passive: true });
          }
        }
      },
      { root: scrollerRoot, rootMargin: RECYCLE_MARGIN, threshold: 0 },
    );
    mountObserver.observe(node);
    recycleObserver.observe(node);
    return () => {
      stopRetry();
      mountObserver.disconnect();
      recycleObserver.disconnect();
    };
  }, [scrollerRoot, recycle]);

  // A remounted body is held at its parked height until the editor is rebuilt,
  // then gets its inner scroll back and is released to its natural height.
  useEffect(() => {
    if (!live || !parked) return;
    const body = bodyRef.current;
    if (!body) {
      setParked(null);
      return;
    }
    const settle = () => {
      if (!bodySettled(body)) return false;
      if (parked.mode === modeRef.current) restoreScroll(body, parked.scroll);
      setParked(null);
      return true;
    };
    if (settle()) return;
    // The spinner going away is a DOM change; an image finishing is a resize.
    const mutations = new MutationObserver(() => {
      if (settle()) disconnect();
    });
    const resizes = new ResizeObserver(() => {
      if (settle()) disconnect();
    });
    const disconnect = () => {
      mutations.disconnect();
      resizes.disconnect();
    };
    mutations.observe(body, { childList: true, subtree: true });
    if (body.firstElementChild) resizes.observe(body.firstElementChild);
    return disconnect;
  }, [live, parked]);

  // `loading` is deliberately not a dependency: setting it would re-run the
  // effect, and the cleanup would cancel the request that just started.
  useEffect(() => {
    if (!live || collapsed || diff) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setLargeAutoFolded(false);
    const requested = revision;
    loadDiff(item)
      .then((loaded) => {
        if (cancelled) return;
        setLoaded({ revision: requested, diff: loaded });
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
  }, [live, collapsed, diff, item, loadDiff, forceEpoch, revision]);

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
      ) : !live && parked ? (
        // Recycled: an empty body of the exact height it had, so the scroll
        // height and everything below stay put.
        <div ref={bodyRef} className="story-card__body" style={{ height: parked.height }} data-story-parked="" />
      ) : (
        <div ref={bodyRef} className="story-card__body" style={parked ? { minHeight: parked.height } : undefined}>
          {loading || !diff || !live ? (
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
  /** Changes whenever the revision/mode behind the cards' diffs changes. */
  revision?: string;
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
  revision = "",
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
          revision={revision}
          loadDiff={loadDiff}
          onToggleViewed={onToggleViewed}
          onOpenSingleDiff={onOpenSingleDiff}
        />
      ))}
    </div>
  );
}
