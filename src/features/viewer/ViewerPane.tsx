import { useEffect, useState, type ComponentType } from "react";
import { FileWarning, RefreshCw } from "lucide-react";
import type { Tab, ViewerProps, Workspace } from "@/types";
import { useT } from "@/i18n";
import { viewerKindForPath } from "@/lib/language";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { CodeViewer } from "./code/CodeViewer";
import { createModuleLoader, type ModuleLoader } from "./shared/lazyModule";
import { runIdleBatches, type IdleBatchRunner } from "./shared/idleQueue";
import {
  planViewerPreload,
  preloadActivityKey,
  type ViewerKey,
} from "./shared/viewerPreloadPlan";
import { useAppStore } from "@/store/appStore";
import { LineIcon } from "@/ui/icon";

type Viewer = ComponentType<ViewerProps>;

const viewer = (importer: () => Promise<Viewer>) => createModuleLoader(importer);

/**
 * Every viewer except the code viewer lives in its own chunk. That keeps the
 * Markdown and notebook pipeline (markdown-it, KaTeX, highlight.js,
 * DOMPurify), the document, media and archive previews and the Git views out
 * of the startup bundle. Code files are the common case and restore at launch,
 * so CodeViewer stays in the entry chunk.
 */
const VIEWERS = {
  markdown: viewer(() => import("./markdown/MarkdownViewer").then((m) => m.MarkdownViewer)),
  image: viewer(() => import("./image/ImageViewer").then((m) => m.ImageViewer)),
  html: viewer(() => import("./html/HtmlPreview").then((m) => m.HtmlPreview)),
  notebook: viewer(() => import("./notebook/NotebookViewer").then((m) => m.NotebookViewer)),
  pdf: viewer(() => import("./pdf/PdfViewer").then((m) => m.PdfViewer)),
  docx: viewer(() => import("./docx/DocxViewer").then((m) => m.DocxViewer)),
  pptx: viewer(() => import("./pptx/PptxViewer").then((m) => m.PptxViewer)),
  xlsx: viewer(() => import("./xlsx/XlsxViewer").then((m) => m.XlsxViewer)),
  zip: viewer(() => import("./zip/ZipViewer").then((m) => m.ZipViewer)),
  media: viewer(() => import("./media/MediaViewer").then((m) => m.MediaViewer)),
  patch: viewer(() => import("@/features/git/PatchViewer").then((m) => m.PatchViewer)),
  gitDiff: viewer(() => import("@/features/git/DiffViewer").then((m) => m.DiffViewer)),
  fileDiff: viewer(() => import("@/features/git/FileCompareViewer").then((m) => m.FileCompareViewer)),
  commit: viewer(() => import("@/features/git/CommitView").then((m) => m.CommitView)),
  range: viewer(() => import("@/features/git/CompareView").then((m) => m.CompareView)),
  gitStory: viewer(() => import("@/features/git/WorktreeStoryViewer").then((m) => m.WorktreeStoryViewer)),
} satisfies Record<ViewerKey, ModuleLoader<Viewer>>;

type SplitViewer = ViewerKey;

/** The split-out viewer for a tab, or null for the eager code viewer. */
function splitViewerFor(tab: Tab): SplitViewer | null {
  if (tab.target.kind === "git-diff") return "gitDiff";
  if (tab.target.kind === "file-diff") return "fileDiff";
  if (tab.target.kind === "commit") return "commit";
  if (tab.target.kind === "git-range") return "range";
  if (tab.target.kind === "git-story") return "gitStory";
  // A revision is always text from git_file_at: the code viewer, read-only.
  if (tab.target.kind === "file-rev") return null;
  const kind = viewerKindForPath(tab.target.path);
  if (kind === "video" || kind === "audio") return "media";
  if (kind === "code" || kind === "unsupported") return null;
  return kind;
}

let preloadStarted = false;

/**
 * Startup settling window after the first viewer chunk is in. Warming waits
 * this long before asking for idle time so the restored tab's own chunk,
 * images, fonts and first layout finish first.
 */
const PRELOAD_START_DELAY_MS = 1500;
/** Gap between viewer chunks so each lands in its own idle slice. */
const PRELOAD_BATCH_GAP_MS = 100;
/** requestIdleCallback timeout: keep moving even when the page is never idle. */
const PRELOAD_IDLE_TIMEOUT_MS = 2000;
/** After the user opens/closes a tab or switches workspace, settle again. */
const PRELOAD_PAUSE_MS = 800;

function canPreload(): boolean {
  if (document.visibilityState === "hidden") return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData !== true;
}

/**
 * Warms the split-out viewers in small idle slices once startup has settled.
 *
 * - Restored/open tabs' viewers warm first, then lighter wrappers. Markdown
 *   and Notebook (they share markdown-it, KaTeX, highlight.js and DOMPurify)
 *   are only warmed when a tab already needs them; heavy PDF/Office/archive
 *   libraries stay lazy inside their viewer and only the small wrapper chunks
 *   warm.
 * - One chunk per idle slice spreads requests and module evaluation instead of
 *   bursting them together.
 * - Tab opens/closes, workspace switches and session restore pause the queue
 *   and it resumes after the user settles; hidden windows and data-saver
 *   connections skip it.
 * - Failures are ignored: a mounting viewer requests its chunk on demand, so
 *   LazyViewer still renders or offers its retry state.
 */
function schedulePreload(first: ModuleLoader<Viewer> | null): void {
  if (preloadStarted) return;
  preloadStarted = true;
  const settled = first ? first.load().catch(() => undefined) : Promise.resolve();
  void settled.then(() => {
    const restored = new Set<ViewerKey>();
    for (const tab of useAppStore.getState().tabs) {
      const split = splitViewerFor(tab);
      if (split) restored.add(split);
    }
    const tasks = planViewerPreload(restored)
      .filter((key) => VIEWERS[key].peek() === null)
      .map((key) => () => {
        void VIEWERS[key].load().catch(() => undefined);
      });
    let runner: IdleBatchRunner | null = null;
    let activityKey = preloadActivityKey(useAppStore.getState());
    const unsubscribe = useAppStore.subscribe((state) => {
      const next = preloadActivityKey(state);
      if (next === activityKey) return;
      activityKey = next;
      runner?.pause(PRELOAD_PAUSE_MS);
    });
    runner = runIdleBatches(tasks, {
      delayMs: PRELOAD_START_DELAY_MS,
      gapMs: PRELOAD_BATCH_GAP_MS,
      idleTimeoutMs: PRELOAD_IDLE_TIMEOUT_MS,
      pausedRetryMs: 500,
      canRun: canPreload,
      onDone: unsubscribe,
    });
  });
}

/**
 * Starts the chunk of the viewer a restored tab needs, before the shell has
 * rendered. Called once at hydration so the chunk download overlaps the first
 * shell render instead of starting from the pane's mount effect.
 */
export function preloadViewerFor(tab: Tab): void {
  const split = splitViewerFor(tab);
  if (split) void VIEWERS[split].load().catch(() => undefined);
}

interface LazyViewerProps extends ViewerProps {
  loader: ModuleLoader<Viewer>;
}

/**
 * Mounts a split-out viewer. A chunk that is already loaded renders on the
 * first frame; otherwise the pane stays empty for the few milliseconds the
 * local chunk takes, which is quieter than a spinner.
 */
function LazyViewer({ loader, ...props }: LazyViewerProps) {
  const t = useT();
  const [Loaded, setLoaded] = useState<Viewer | null>(() => loader.peek());
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Loaded) return;
    let alive = true;
    loader.load().then(
      // A component is a function, so it must not be passed as an updater.
      (component) => {
        if (alive) setLoaded(() => component);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [loader, Loaded, attempt]);

  if (Loaded) return <Loaded {...props} />;
  if (!failed) return null;
  return (
    <EmptyState
      icon={FileWarning}
      title={t("common.error")}
      action={
        <Button
          size="sm"
          variant="soft"
          onClick={() => {
            setFailed(false);
            setAttempt((value) => value + 1);
          }}
        >
          <LineIcon icon={RefreshCw} size={14} />
          {t("common.retry")}
        </Button>
      }
    />
  );
}

interface ViewerPaneProps {
  tab: Tab;
  workspace: Workspace;
  /**
   * True for the pane that owns the focused context. Markdown viewers use it
   * to publish outline headings only while their pane is focused, so two open
   * documents never fight over the shared outline.
   */
  active?: boolean;
}

export function ViewerPane({ tab, workspace, active = true }: ViewerPaneProps) {
  const split = splitViewerFor(tab);
  // Only the first pane's viewer matters: preloadStarted makes later calls no-ops.
  useEffect(() => schedulePreload(split ? VIEWERS[split] : null), []);
  if (!split) return <CodeViewer tab={tab} workspace={workspace} active={active} />;
  // Keyed by viewer: a rename that changes the file kind must remount.
  return <LazyViewer key={split} loader={VIEWERS[split]} tab={tab} workspace={workspace} active={active} />;
}
