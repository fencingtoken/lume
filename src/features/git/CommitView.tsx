import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  Binary,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Columns2,
  Copy,
  FileDiff,
  GitCommitHorizontal,
  Hash,
  List,
  ListTree,
  MessageSquare,
  RefreshCw,
  Rows2,
  ScrollText,
} from "lucide-react";
import type { GitCommitDetail, GitCommitFile, GitDiff, ViewerProps } from "@/types";
import { useLanguage, useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { formatDateTime, formatTime } from "@/lib/format";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { Spinner } from "@/ui/Spinner";
import { DiffSurface, type DiffNavState, type DiffSurfaceHandle } from "./DiffSurface";
import { ImageDiffSurface, isImageDiffPath } from "./ImageDiffSurface";
import { StoryDiffList, type StoryFileItem } from "./StoryDiffList";
import { buildCommitPatch, commitMessageText } from "./commitActions";
import { CommitRefs } from "./CommitRefs";
import { useGitCopy } from "./useGitCopy";
import { useChangesView } from "./changesView";
import {
  buildCommitTree,
  pathAncestors,
  visibleTreeRows,
  type GitTreeDir,
  type GitTreeNode,
} from "./gitTree";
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
import { LineIcon } from "@/ui/icon";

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
  // Commit tabs opened from a multi-root Changes/History pane remember the
  // repository root; older tabs fall back to the workspace's primary root.
  const rootPath =
    tab.target.kind === "commit" && tab.target.rootPath
      ? tab.target.rootPath
      : workspace.path;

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
  const [layout, setLayout] = useState<"single" | "story">("single");
  const [diffCopying, setDiffCopying] = useState(false);
  const surfaceRef = useRef<DiffSurfaceHandle>(null);
  const [nav, setNav] = useState<DiffNavState>({ index: -1, count: 0 });
  const { toast, show, copy } = useGitCopy();
  const hasChanges = nav.count > 0;

  useEffect(() => {
    if (!commitId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .gitCommitDetail(rootPath, commitId)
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
  }, [rootPath, commitId, reload]);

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
      setDiffLoading(false);
      return;
    }
    // A new commit arrives before the selection effect re-points `selected`;
    // skip the read for a path this commit does not touch.
    if (!detail.files.some((file) => file.path === selected)) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(null);
    api
      .gitCommitDiff(rootPath, commitId, selected)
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
  }, [detail, selected, rootPath, commitId, diffReload]);

  const storyItems = useMemo<StoryFileItem[]>(
    () =>
      (detail?.files ?? []).map((f) => ({
        key: f.path,
        relPath: f.path,
        oldPath: f.oldPath,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        binary: f.binary,
      })),
    [detail],
  );
  const loadCommitStoryDiff = useCallback(
    (item: StoryFileItem) => api.gitCommitDiff(rootPath, commitId, item.relPath),
    [rootPath, commitId],
  );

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
    void copy(detail.commit.id, t("git.hashCopied"), t("git.copyFailed"));
  };

  const copyCommitMessage = () => {
    if (!detail || !detail.commit.summary.trim()) return;
    void copy(commitMessageText(detail.commit), t("git.copied"), t("git.copyFailed"));
  };

  const copyCommitDiff = async () => {
    if (!detail || diffCopying) return;
    setDiffCopying(true);
    try {
      const patch = await buildCommitPatch(rootPath, detail.commit.id);
      await copy(patch, t("git.copied"), t("git.copyFailed"));
    } catch (reason: unknown) {
      show(t("git.copyFailed") + " · " + errorMessage(reason), "error");
    } finally {
      setDiffCopying(false);
    }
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
          <LineIcon icon={CircleAlert} size={20} />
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
            <Segmented
              size="sm"
              value={layout}
              onChange={setLayout}
              options={[
                { value: "single", label: t("git.story.singleView"), icon: FileDiff },
                { value: "story", label: t("git.story.storyView"), icon: ScrollText },
              ]}
            />
            <div className="commit-head__actions">
              <IconButton
                icon={Copy}
                size="sm"
                label={t("git.copyHash")}
                onClick={copyCommitHash}
              />
              <IconButton
                icon={MessageSquare}
                size="sm"
                label={t("git.copyMessage")}
                onClick={copyCommitMessage}
                disabled={!commit.summary.trim()}
              />
              <IconButton
                icon={FileDiff}
                size="sm"
                label={t("git.copyDiff")}
                onClick={() => void copyCommitDiff()}
                disabled={diffCopying}
                className={diffCopying ? "is-busy" : undefined}
              />
            </div>
          </div>
        </div>
        <CommitRefs
          refs={commit.refs}
          localOnly={commit.localOnly}
          className="commit-head__refs"
        />
        {body ? <pre className="commit-head__body">{body}</pre> : null}
      </header>

      {layout === "story" ? (
        <StoryDiffList
          items={storyItems}
          mode={mode}
          workspaceId={workspace.id}
          loadDiff={loadCommitStoryDiff}
        />
      ) : (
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
              <LineIcon icon={Calendar} size={14} aria-hidden="true" />
              <span title={new Date(normalizeTime(commit.time)).toISOString()}>
                {formatDateTime(normalizeTime(commit.time), language)}
              </span>
              <span className="commit-meta__relative">{formatTime(normalizeTime(commit.time), language)}</span>
            </div>
            <div className="commit-meta__row commit-meta__row--muted">
              <LineIcon icon={GitCommitHorizontal} size={14} aria-hidden="true" />
              <span className="commit-meta__parents">
                {commit.parents.length ? commit.parents.map((parent) => parent.slice(0, 7)).join(" · ") : "—"}
              </span>
            </div>
            <div className="commit-meta__hash">
              <LineIcon icon={Hash} size={14} aria-hidden="true" />
              <code className="commit-meta__sha" title={commit.id}>
                {commit.id}
              </code>
            </div>
          </section>

          <CommitFilesSection files={detail.files} selected={selected} onSelect={setSelected} />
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
                  <div
                    className="diff-nav"
                    role="group"
                    aria-label={t("git.changeCount", {
                      current: Math.max(0, nav.index + 1),
                      total: nav.count,
                    })}
                  >
                    <IconButton
                      icon={ChevronUp}
                      size="sm"
                      label={t("git.prevChange")}
                      onClick={() => surfaceRef.current?.prevChange()}
                      disabled={!hasChanges || nav.index <= 0}
                    />
                    <span className="diff-nav__count" aria-live="polite">
                      {t("git.changeCount", { current: Math.max(0, nav.index + 1), total: nav.count })}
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
                ) : !diff ? (
                  <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} />
                ) : unchanged ? (
                  <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} description={selectedFile.path} />
                ) : (
                  <DiffSurface
                    ref={surfaceRef}
                    original={diff.original}
                    modified={diff.modified}
                    path={selectedFile.path}
                    mode={mode}
                    sideLabels={{
                      original: commit.parents[0]?.slice(0, 7) ?? t("git.diff.sideNoParent"),
                      modified: commit.shortId,
                      originalTitle: commit.parents[0]
                        ? t("git.diff.sideParentTitle", { id: commit.parents[0].slice(0, 7) })
                        : t("git.diff.sideNoParent"),
                      modifiedTitle: t("git.diff.sideCommitTitle", { id: commit.shortId }),
                    }}
                    autoFocusFirstChunk
                    onNavChange={setNav}
                  />
                )}
              </div>
            </>
          )}
        </section>
      </div>
      )}

      {toast ? (
        <div
          className={"git-toast git-toast--" + toast.tone}
          role={toast.tone === "error" ? "alert" : "status"}
          aria-live="polite"
        >
          {toast.tone === "error" ? <LineIcon icon={CircleAlert} size={14} /> : <LineIcon icon={Check} size={14} />}
          <span>{toast.message}</span>
        </div>
      ) : null}
    </div>
  );
}

/** Large commits start one folder level deep so the pane stays scannable. */
const COMMIT_TREE_COLLAPSE_THRESHOLD = 200;

/** Both layouts place rows on a 28px row + 1px gap grid. */
const COMMIT_ROW_PITCH = 29;
const FLAT_RENDER_COUNT = 40;
const FLAT_OVERSCAN = 8;
/** Sticky "changed files" header above the rows, in px. */
const FLAT_HEADER_ESTIMATE = 34;

/** "a/b/c.ts" -> "a/b"; null for a top-level file. */
function parentDirPath(path: string): string | null {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : null;
}

/**
 * Everything a row needs, translated once for the whole list. Rows then mount
 * without a store subscription or t() call each, which is what keeps a 275-row
 * flat/tree switch inside one frame.
 */
interface CommitFileView {
  file: GitCommitFile;
  name: string;
  dir: string;
  title: string;
  statusLetter: string;
  statusLabel: string;
  binaryLabel: string;
  additions: string;
  deletions: string;
}

function commitFileView(file: GitCommitFile, t: ReturnType<typeof useT>): CommitFileView {
  return {
    file,
    name: fileBase(file.path),
    dir: fileDir(file.path),
    title: file.oldPath ? file.oldPath + " → " + file.path : file.path,
    statusLetter: STATUS_LETTER[file.status],
    statusLabel: t(STATUS_LABEL_KEY[file.status]),
    binaryLabel: t("git.binary"),
    additions: file.additions > 0 ? t("git.additions", { n: file.additions }) : "",
    deletions: file.deletions > 0 ? t("git.deletions", { n: file.deletions }) : "",
  };
}

const CommitFileRow = memo(function CommitFileRow({
  view,
  depth,
  showDir,
  active,
  top,
  onSelect,
}: {
  view: CommitFileView;
  depth: number;
  showDir: boolean;
  active: boolean;
  /** Flat virtual rows are absolutely positioned at this offset. */
  top?: number;
  onSelect: (path: string) => void;
}) {
  const { file } = view;
  const indent = showDir ? undefined : { paddingLeft: 20 + depth * 14 };
  const style: React.CSSProperties = top === undefined
    ? (indent ?? {})
    : { position: "absolute", top, left: 0, right: 0, ...indent };
  return (
    <button
      type="button"
      data-commit-file
      data-commit-row
      data-row-key={"f:" + file.path}
      data-file-path={file.path}
      data-depth={depth}
      data-status={file.status}
      data-selected={active ? "true" : undefined}
      className={clsx("commit-file", "git-row", "git-tree__file", active && "is-active")}
      style={style}
      title={view.title}
      aria-label={view.title + " — " + view.statusLabel}
      aria-pressed={active}
      onClick={() => onSelect(file.path)}
    >
      <span className={"commit-file__badge commit-file__badge--" + file.status} aria-hidden="true">
        {view.statusLetter}
      </span>
      <span className="commit-file__text">
        <span className="commit-file__name">{view.name}</span>
        {showDir && view.dir ? <span className="commit-file__dir">{view.dir}</span> : null}
      </span>
      <span className="commit-file__stats">
        {file.binary ? (
          <LineIcon icon={Binary} size={12} aria-label={view.binaryLabel} />
        ) : (
          <>
            {view.additions ? <span className="commit-file__add">{view.additions}</span> : null}
            {view.deletions ? <span className="commit-file__del">{view.deletions}</span> : null}
          </>
        )}
      </span>
    </button>
  );
});

const CommitDirRow = memo(function CommitDirRow({
  node,
  depth,
  open,
  top,
  t,
  onToggle,
}: {
  node: GitTreeDir;
  depth: number;
  open: boolean;
  /** Absolute row offset inside the tree canvas (same 29px pitch as files). */
  top: number;
  t: ReturnType<typeof useT>;
  onToggle: (path: string, open: boolean) => void;
}) {
  const statuses = node.statuses.map((status) => t(STATUS_LABEL_KEY[status])).join(" / ");
  const summary =
    node.count === 1
      ? t("git.folderStatusOne", { statuses })
      : t("git.folderStatus", { count: node.count, statuses });
  return (
    <button
      type="button"
      data-commit-row
      data-row-key={"d:" + node.path}
      data-dir-path={node.path}
      data-depth={depth}
      data-dir-toggle
      className="git-tree__dir-main commit-tree__dir"
      aria-expanded={open}
      aria-label={node.name + " — " + summary}
      title={node.path + " — " + summary}
      style={{ position: "absolute", top, left: 0, right: 0, paddingLeft: 4 + depth * 14 }}
      onClick={() => onToggle(node.path, open)}
    >
      {/* Two static icons instead of a rotating one: no transform layer. */}
      <LineIcon
        icon={open ? ChevronDown : ChevronRight}
        size={12}
        className="git-tree__chevron"
        aria-hidden="true"
      />
      <span className="git-tree__dir-name">{node.name}</span>
      <span className="git-tree__count" aria-hidden="true">
        {node.count}
      </span>
    </button>
  );
});

/**
 * Changed files of one commit, with the tree/flat toggle in the section head.
 *
 * The tree is memoized on the (immutable) file list; collapsing only remounts
 * the rows below one folder. File rows are memoized and keyed by path, so
 * selecting another file re-renders two rows instead of all 275.
 */
export function CommitFilesSection({
  files,
  selected,
  onSelect,
}: {
  files: GitCommitFile[];
  selected: string | null;
  onSelect: (path: string) => void;
}) {
  const t = useT();
  const [view, setView] = useChangesView();
  const treeListRef = useRef<HTMLDivElement>(null);
  const flatListRef = useRef<HTMLDivElement>(null);
  // Flat lists can hold hundreds of rows; only a window around the viewport is
  // rendered, positioned inside a fixed-height canvas so the scroll height never
  // changes. Toggling to the tree then swaps 40 rows instead of 275, which is
  // the difference between 24 ms and under 16 ms in WebKit.
  const sectionRef = useRef<HTMLElement>(null);
  const [flatScroll, setFlatScroll] = useState(0);
  // Only the flat list virtualizes on scroll. Ignoring scroll events while the
  // tree is active avoids a hidden flat re-render every time the shorter tree
  // clamps the section's scrollTop.
  useEffect(() => {
    if (view !== "flat") return;
    const section = sectionRef.current;
    if (section) setFlatScroll(section.scrollTop);
  }, [view]);

  const tree = useMemo(() => buildCommitTree(files), [files]);
  const [fileViews, flatViews] = useMemo(() => {
    const byPath = new Map<string, CommitFileView>();
    const flat: CommitFileView[] = [];
    for (const file of files) {
      const entry = commitFileView(file, t);
      byPath.set(file.path, entry);
      flat.push(entry);
    }
    flat.sort((a, b) => a.file.path.toLowerCase().localeCompare(b.file.path.toLowerCase()));
    return [byPath, flat] as const;
  }, [files, t]);

  // A 200+ file commit starts one level down; smaller ones open fully.
  const oneLevel = files.length > COMMIT_TREE_COLLAPSE_THRESHOLD;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const isDirOpen = useCallback(
    (node: GitTreeDir, depth: number) => expanded[node.path] ?? (oneLevel ? depth === 0 : true),
    [expanded, oneLevel],
  );
  const onToggleDir = useCallback((path: string, open: boolean) => {
    setExpanded((current) => ({ ...current, [path]: !open }));
  }, []);

  const rows = useMemo(
    () => (view === "tree" ? visibleTreeRows(tree, isDirOpen) : []),
    [view, tree, isDirOpen],
  );

  // The window is kept small even while the tree is active: the hidden flat
  // list should not recreate 275 rows just because the tree is on screen.
  const flatWindow = useMemo(() => {
    const total = flatViews.length;
    if (total <= FLAT_RENDER_COUNT) return { start: 0, end: total };
    const first = Math.max(
      0,
      Math.floor(Math.max(0, flatScroll - FLAT_HEADER_ESTIMATE) / COMMIT_ROW_PITCH) - FLAT_OVERSCAN,
    );
    return { start: first, end: Math.min(total, first + FLAT_RENDER_COUNT) };
  }, [flatViews.length, flatScroll]);

  // A selection made elsewhere (first file after load, keyboard) may sit inside
  // a folder the user collapsed. Open just its ancestors, once per selection.
  useEffect(() => {
    if (!selected) return;
    const ancestors = pathAncestors(selected);
    if (ancestors.length === 0) return;
    setExpanded((current) => {
      let changed = false;
      const next = { ...current };
      for (const path of ancestors) {
        if (next[path] !== true) {
          next[path] = true;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [selected]);

  // A selected file outside the flat virtual window scrolls the section once,
  // when the selection changes. Manual scrolling must not pull it back here.
  const revealed = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!selected || view !== "flat") return;
    const index = flatViews.findIndex((entry) => entry.file.path === selected);
    const section = sectionRef.current;
    if (index < 0 || !section) return;
    const top = FLAT_HEADER_ESTIMATE + index * COMMIT_ROW_PITCH;
    const visibleTop = section.scrollTop;
    if (top < visibleTop || top + 28 > visibleTop + section.clientHeight) {
      const next = Math.max(0, top - section.clientHeight / 2);
      section.scrollTop = next;
      setFlatScroll(next);
    }
  }, [selected, view, flatViews]);

  // Once the row exists (tree expansion or flat window), bring it into view.
  useLayoutEffect(() => {
    const key = view + ":" + (selected ?? "");
    if (!selected) {
      revealed.current = null;
      return;
    }
    if (revealed.current === key) return;
    const container = view === "tree" ? treeListRef.current : flatListRef.current;
    const row = container?.querySelector<HTMLElement>('[data-commit-file][data-selected="true"]');
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    revealed.current = key;
  }, [selected, rows, view, flatScroll, flatWindow, flatViews]);

  // Virtualized flat rows re-render on scroll; keyboard boundary moves queue the
  // next path here so focus lands once the row exists.
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingFocus) return;
    const container = view === "flat" ? flatListRef.current : treeListRef.current;
    const target = Array.from(
      container?.querySelectorAll<HTMLElement>("[data-commit-file]") ?? [],
    ).find((item) => item.dataset.filePath === pendingFocus);
    if (!target) return;
    setPendingFocus(null);
    target.focus();
  }, [pendingFocus, flatScroll, view]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    const rowElements = Array.from(container.querySelectorAll<HTMLElement>("[data-commit-row]"));
    const index = rowElements.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    const row = rowElements[index];
    const depth = Number(row.dataset.depth ?? "0");
    const focusAt = (next: number) => rowElements[next]?.focus();

    // Flat lists are windowed at 40+ rows; moving past the window edge scrolls
    // one row and focuses the target when it mounts. Home/End jump the whole
    // list instead of the rendered window.
    if (view === "flat") {
      const flatIndex = flatViews.findIndex((entry) => entry.file.path === row.dataset.filePath);
      const section = sectionRef.current;
      if (event.key === "ArrowDown" && index === rowElements.length - 1 && flatIndex < flatViews.length - 1) {
        event.preventDefault();
        setPendingFocus(flatViews[flatIndex + 1].file.path);
        if (section) section.scrollTop += COMMIT_ROW_PITCH;
        return;
      }
      if (event.key === "ArrowUp" && index === 0 && flatIndex > 0) {
        event.preventDefault();
        setPendingFocus(flatViews[flatIndex - 1].file.path);
        if (section) section.scrollTop = Math.max(0, section.scrollTop - COMMIT_ROW_PITCH);
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const target = event.key === "Home" ? flatViews[0] : flatViews[flatViews.length - 1];
        setPendingFocus(target.file.path);
        if (section) section.scrollTop = event.key === "Home" ? 0 : section.scrollHeight;
        return;
      }
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(Math.min(rowElements.length - 1, index + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(Math.max(0, index - 1));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusAt(rowElements.length - 1);
      return;
    }
    if (event.key === "ArrowLeft") {
      if (view !== "tree") return;
      const dirPath = row.dataset.dirPath;
      if (!dirPath) {
        const filePath = row.dataset.filePath;
        const parent = filePath ? parentDirPath(filePath) : null;
        if (!parent) return;
        const parentRow = rowElements.find((item) => item.dataset.dirPath === parent);
        if (!parentRow) return;
        event.preventDefault();
        parentRow.focus();
        return;
      }
      if (row.getAttribute("aria-expanded") === "true") {
        event.preventDefault();
        onToggleDir(dirPath, true);
        return;
      }
      const parent = parentDirPath(dirPath);
      if (!parent) return;
      const parentRow = rowElements.find((item) => item.dataset.dirPath === parent);
      if (!parentRow) return;
      event.preventDefault();
      parentRow.focus();
      return;
    }
    if (event.key === "ArrowRight") {
      if (view !== "tree") return;
      const dirPath = row.dataset.dirPath;
      if (!dirPath) return;
      const open = row.getAttribute("aria-expanded") === "true";
      if (!open) {
        event.preventDefault();
        onToggleDir(dirPath, false);
        // The children mount after this commit; focus the first one then.
        requestAnimationFrame(() => {
          const nextRows = Array.from(container.querySelectorAll<HTMLElement>("[data-commit-row]"));
          const at = nextRows.indexOf(row);
          const child = at >= 0 ? nextRows[at + 1] : undefined;
          if (child && Number(child.dataset.depth) === depth + 1) child.focus();
        });
        return;
      }
      const child = rowElements[index + 1];
      if (child && Number(child.dataset.depth) === depth + 1) {
        event.preventDefault();
        child.focus();
      }
    }
  };

  const toggle = (
    <div className="git-view-toggle" role="group" aria-label={t("git.changesView")}>
      <button
        type="button"
        className={clsx("git-view-btn", view === "tree" && "is-active")}
        data-view="tree"
        aria-pressed={view === "tree"}
        aria-label={t("git.viewTree")}
        title={t("git.viewTree")}
        onClick={() => setView("tree")}
      >
        <LineIcon icon={ListTree} size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={clsx("git-view-btn", view === "flat" && "is-active")}
        data-view="flat"
        aria-pressed={view === "flat"}
        aria-label={t("git.viewFlat")}
        title={t("git.viewFlat")}
        onClick={() => setView("flat")}
      >
        <LineIcon icon={List} size={14} aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <section
      ref={sectionRef}
      className="commit-files"
      data-mode={view}
      aria-label={t("git.commitView.changes")}
      onScroll={(event) => {
        if (view === "flat") setFlatScroll(event.currentTarget.scrollTop);
      }}
    >
      <header className="commit-files__head">
        <span>{t("git.commitView.changes")}</span>
        <div className="commit-files__head-end">
          {toggle}
          <span className="commit-files__count">{files.length}</span>
        </div>
      </header>
      {files.length === 0 ? (
        <EmptyState icon={FileDiff} title={t("git.diffNoChanges")} compact />
      ) : view === "tree" ? (
        <div
          ref={treeListRef}
          className="commit-files__list git-tree"
          data-layout="tree"
          onKeyDown={handleKeyDown}
        >
          <div
            className="commit-tree__canvas"
            style={{ height: rows.length * COMMIT_ROW_PITCH }}
          >
            {rows.map(({ node, depth }: { node: GitTreeNode; depth: number }, index) => {
              const top = index * COMMIT_ROW_PITCH;
              return node.kind === "dir" ? (
                <CommitDirRow
                  key={"d:" + node.path}
                  node={node}
                  depth={depth}
                  open={isDirOpen(node, depth)}
                  top={top}
                  t={t}
                  onToggle={onToggleDir}
                />
              ) : (
                <CommitFileRow
                  key={"f:" + node.relPath}
                  view={fileViews.get(node.relPath) as CommitFileView}
                  depth={depth}
                  showDir={false}
                  top={top}
                  active={node.relPath === selected}
                  onSelect={onSelect}
                />
              );
            })}
          </div>
        </div>
      ) : (
        <div
          ref={flatListRef}
          className="commit-files__list"
          data-layout="flat"
          onKeyDown={handleKeyDown}
        >
          <div
            className="commit-files__flat"
            style={{ height: flatViews.length * COMMIT_ROW_PITCH }}
          >
            {flatViews.slice(flatWindow.start, flatWindow.end).map((entry, offset) => (
              <CommitFileRow
                key={"f:" + entry.file.path}
                view={entry}
                depth={0}
                showDir
                top={(flatWindow.start + offset) * COMMIT_ROW_PITCH}
                active={entry.file.path === selected}
                onSelect={onSelect}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}