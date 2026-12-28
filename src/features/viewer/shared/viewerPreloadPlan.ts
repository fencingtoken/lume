/**
 * Viewer chunk preload planning.
 *
 * Every split-out viewer chunk is a lightweight wrapper except MarkdownViewer,
 * which carries the whole Markdown rendering stack (markdown-it, highlight.js,
 * KaTeX, DOMPurify). Heavy libraries inside the other viewers (pdf.js, SheetJS,
 * pptx-preview) stay lazy inside their viewer and are never pulled in here.
 */
export const VIEWER_KEYS = [
  "markdown",
  "image",
  "html",
  "notebook",
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "zip",
  "media",
  "patch",
  "gitDiff",
  "fileDiff",
  "commit",
  "range",
  "gitStory",
] as const;

export type ViewerKey = (typeof VIEWER_KEYS)[number];

/**
 * Default warm-up order once startup has settled: restored tabs are promoted
 * ahead of this list, then the lighter, more frequently opened viewers warm
 * before the Office/archive/media wrappers and Git history views.
 */
export const PRELOAD_ORDER: readonly ViewerKey[] = [
  "image",
  "html",
  "gitDiff",
  "patch",
  "fileDiff",
  "commit",
  "range",
  "notebook",
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "zip",
  "media",
  "gitStory",
  "markdown",
];

/**
 * Chunks whose cost is high enough that they are only preloaded when an open
 * or restored tab already references them. MarkdownViewer and NotebookViewer
 * both pull in the Markdown rendering stack (markdown-it, highlight.js, KaTeX,
 * DOMPurify), so code-only sessions keep them on demand.
 */
export const RESTORE_ONLY_PRELOAD: ReadonlySet<ViewerKey> = new Set(["markdown", "notebook"]);

/**
 * Orders the viewer chunks to warm after startup. Restored viewers come first
 * so switching to an already-open tab is instant; then the default order, minus
 * restore-only chunks that no open tab needs.
 */
export function planViewerPreload(restored: ReadonlySet<ViewerKey>): ViewerKey[] {
  const plan: ViewerKey[] = [];
  const add = (key: ViewerKey) => {
    if (!plan.includes(key)) plan.push(key);
  };
  for (const key of PRELOAD_ORDER) if (restored.has(key)) add(key);
  for (const key of PRELOAD_ORDER) if (!RESTORE_ONLY_PRELOAD.has(key)) add(key);
  return plan;
}

export interface PreloadActivityState {
  hydrated: boolean;
  activeWorkspaceId: string | null;
  activeTabId: string | null;
  secondaryTabId: string | null;
  welcomeOpen: boolean;
  tabs: ReadonlyArray<{
    id: string;
    reloadToken?: number | null;
    target: { kind: string; path?: string };
  }>;
}

/**
 * A compact snapshot of user navigation: workspace, visible tabs and their
 * targets. Background warming watches this so a tab open, tab close, workspace
 * switch or session restore pauses preloading until the user settles again.
 */
export function preloadActivityKey(state: PreloadActivityState): string {
  const tabs = state.tabs.map((tab) => {
    const target = tab.target.kind === "file" ? tab.target.path : tab.target.kind;
    return tab.id + ":" + target + ":" + (tab.reloadToken ?? 0);
  });
  return [
    state.hydrated ? "1" : "0",
    state.activeWorkspaceId ?? "",
    state.activeTabId ?? "",
    state.secondaryTabId ?? "",
    state.welcomeOpen ? "1" : "0",
    tabs.join(","),
  ].join("|");
}
