import { useEffect, useState, type ComponentType } from "react";
import { FileWarning, RefreshCw } from "lucide-react";
import type { Tab, ViewerProps, Workspace } from "@/types";
import { useT } from "@/i18n";
import { viewerKindForPath } from "@/lib/language";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { CodeViewer } from "./code/CodeViewer";
import { createModuleLoader, whenIdle, type ModuleLoader } from "./shared/lazyModule";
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
} satisfies Record<string, ModuleLoader<Viewer>>;

type SplitViewer = keyof typeof VIEWERS;

/** The split-out viewer for a tab, or null for the eager code viewer. */
function splitViewerFor(tab: Tab): SplitViewer | null {
  if (tab.target.kind === "git-diff") return "gitDiff";
  if (tab.target.kind === "file-diff") return "fileDiff";
  if (tab.target.kind === "commit") return "commit";
  const kind = viewerKindForPath(tab.target.path);
  if (kind === "video" || kind === "audio") return "media";
  if (kind === "code" || kind === "unsupported") return null;
  return kind;
}

let preloadScheduled = false;

/**
 * Warms the split-out chunks once the app is idle, so the first Markdown file,
 * PDF or diff of a session opens without an empty frame. Failures are ignored
 * here: a mounting viewer requests its chunk again.
 */
function schedulePreload(): void {
  if (preloadScheduled) return;
  preloadScheduled = true;
  whenIdle(() => {
    for (const loader of Object.values(VIEWERS)) void loader.load().catch(() => undefined);
  }, 4000);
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
  useEffect(schedulePreload, []);
  const split = splitViewerFor(tab);
  if (!split) return <CodeViewer tab={tab} workspace={workspace} active={active} />;
  // Keyed by viewer: a rename that changes the file kind must remount.
  return <LazyViewer key={split} loader={VIEWERS[split]} tab={tab} workspace={workspace} active={active} />;
}
