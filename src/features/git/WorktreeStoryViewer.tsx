import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronsDownUp, ChevronsUpDown, Columns2, FileDiff, Rows2, ScrollText } from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { api } from "@/lib/ipc";
import { compactHomePath, normalizeSlashes } from "@/lib/path";
import { rootsOf, useAppStore } from "@/store/appStore";
import { reviewFiles } from "@/store/slices/review";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import { LineIcon } from "@/ui/icon";
import { DiffWhitespaceToggle } from "./DiffSurface";
import { readDiffMode, writeDiffMode, type DiffMode } from "./diffModel";
import { StoryDiffList, type StoryFileItem } from "./StoryDiffList";
import "./styles/story-diff.css";

export function WorktreeStoryViewer({ tab, workspace }: ViewerProps) {
  const t = useT();
  const target = tab.target.kind === "git-story" ? tab.target : null;
  const rootPath = target?.rootPath ?? workspace.path;
  const root = useMemo(
    () => rootsOf(workspace).find((r) => r.path === rootPath) ?? null,
    [workspace, rootPath],
  );
  const rootStatuses = useAppStore((state) => (root ? state.rootGitStatus[root.id] : undefined));
  const wsStatuses = useAppStore((state) => state.gitStatus[workspace.id]);
  // Bumped by stage/discard/commit/hunk writes and by .git changes; the
  // working-tree story cards must re-read their diffs when it moves, not only
  // when the status list changes.
  const gitMetadataVersion = useAppStore((state) => state.gitMetadataVersion);
  const fsRevision = useAppStore((state) => state.fsRevision[workspace.id] ?? 0);
  const fsChangedPaths = useAppStore((state) => state.fsChangedPaths[workspace.id]);
  const reviewMarks = useAppStore((state) => state.reviewMarks[rootPath]);
  const toggleReviewed = useAppStore((state) => state.toggleReviewed);
  const openDiff = useAppStore((state) => state.openDiff);

  const [mode, setMode] = useState<DiffMode>(readDiffMode);
  const [forceState, setForceState] = useState<{ collapsed: boolean | null; epoch: number }>({
    collapsed: null,
    epoch: 0,
  });

  const statuses = rootStatuses ?? wsStatuses ?? [];
  const ordered = useMemo(() => reviewFiles(statuses), [statuses]);

  const items = useMemo<StoryFileItem[]>(
    () =>
      ordered.map((f) => ({
        key: rootPath + ":" + f.relPath,
        relPath: f.relPath,
        absolutePath: f.path,
        status: f.status,
        viewed: Boolean(reviewMarks?.[f.relPath]),
      })),
    [ordered, rootPath, reviewMarks],
  );

  // File writes elsewhere in the workspace (build output, another editor) must
  // not reload every visible card. Only a batch that names one of the files in
  // this story (or a folder above it) bumps the cards' revision.
  const [fsEpoch, setFsEpoch] = useState(0);
  const seenFsRevision = useRef(fsRevision);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    if (seenFsRevision.current === fsRevision) return;
    seenFsRevision.current = fsRevision;
    const changed = (fsChangedPaths ?? []).map((path) => normalizeSlashes(path));
    if (changed.length === 0) return;
    const touchesStory = itemsRef.current.some((item) =>
      changed.some(
        (path) =>
          path === item.relPath ||
          path.endsWith("/" + item.relPath) ||
          item.relPath.startsWith(path + "/"),
      ),
    );
    if (touchesStory) setFsEpoch((value) => value + 1);
  }, [fsRevision, fsChangedPaths]);

  const loadDiff = useCallback(
    (item: StoryFileItem) => api.gitWorktreeDiff(rootPath, item.relPath),
    [rootPath],
  );

  const handleToggleViewed = useCallback(
    (item: StoryFileItem) => {
      void toggleReviewed(rootPath, item.relPath);
    },
    [toggleReviewed, rootPath],
  );

  const handleOpenSingle = useCallback(
    (item: StoryFileItem) => {
      if (item.absolutePath) openDiff(item.absolutePath, item.status, undefined, workspace.id);
    },
    [openDiff, workspace.id],
  );

  const changeMode = (next: DiffMode) => {
    setMode(next);
    writeDiffMode(next);
  };

  return (
    <div className="story-diff" data-story-root={rootPath}>
      <header className="story-diff__head">
        <div className="story-diff__title">
          <LineIcon icon={ScrollText} size={16} aria-hidden="true" />
          <span>{t("git.story.title")}</span>
          <span className="story-diff__sub" title={rootPath}>
            {t("git.changedFiles", { n: items.length })} · {compactHomePath(rootPath)}
          </span>
        </div>
        <span className="story-diff__spacer" />
        <div className="story-diff__actions">
          <IconButton
            icon={ChevronsDownUp}
            size="sm"
            label={t("git.story.collapseAll")}
            tip={t("git.story.collapseAll")}
            onClick={() => setForceState((s) => ({ collapsed: true, epoch: s.epoch + 1 }))}
          />
          <IconButton
            icon={ChevronsUpDown}
            size="sm"
            label={t("git.story.expandAll")}
            tip={t("git.story.expandAll")}
            onClick={() => setForceState((s) => ({ collapsed: false, epoch: s.epoch + 1 }))}
          />
          <DiffWhitespaceToggle />
          <Segmented
            size="sm"
            value={mode}
            onChange={changeMode}
            options={[
              { value: "split", label: t("git.diffSplit"), icon: Columns2 },
              { value: "unified", label: t("git.diffUnified"), icon: Rows2 },
            ]}
          />
        </div>
      </header>
      {items.length === 0 ? (
        <EmptyState icon={FileDiff} title={t("git.clean")} description={t("git.cleanHint")} />
      ) : (
        <StoryDiffList
          items={items}
          mode={mode}
          workspaceId={workspace.id}
          revision={rootPath + ":" + gitMetadataVersion + ":" + fsEpoch}
          forceCollapsed={forceState.collapsed}
          forceEpoch={forceState.epoch}
          loadDiff={loadDiff}
          onToggleViewed={handleToggleViewed}
          onOpenSingleDiff={handleOpenSingle}
        />
      )}
    </div>
  );
}
