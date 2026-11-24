import type { Tab, Workspace } from "@/types";
import { viewerKindForPath } from "@/lib/language";
import { CodeViewer } from "./code/CodeViewer";
import { ImageViewer } from "./image/ImageViewer";
import { HtmlPreview } from "./html/HtmlPreview";
import { MarkdownViewer } from "./markdown/MarkdownViewer";
import { NotebookViewer } from "./notebook/NotebookViewer";
import { PdfViewer } from "./pdf/PdfViewer";
import { DocxViewer } from "./docx/DocxViewer";
import { PptxViewer } from "./pptx/PptxViewer";
import { XlsxViewer } from "./xlsx/XlsxViewer";
import { ZipViewer } from "./zip/ZipViewer";
import { MediaViewer } from "./media/MediaViewer";
import { DiffViewer } from "@/features/git/DiffViewer";
import { FileCompareViewer } from "@/features/git/FileCompareViewer";
import { CommitView } from "@/features/git/CommitView";
import { PatchViewer } from "@/features/git/PatchViewer";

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
  const props = { tab, workspace, active };

  if (tab.target.kind === "git-diff") return <DiffViewer {...props} />;
  if (tab.target.kind === "file-diff") return <FileCompareViewer {...props} />;
  if (tab.target.kind === "commit") return <CommitView {...props} />;

  const kind = viewerKindForPath(tab.target.path);
  if (kind === "markdown") return <MarkdownViewer {...props} />;
  if (kind === "image") return <ImageViewer {...props} />;
  if (kind === "html") return <HtmlPreview {...props} />;
  if (kind === "notebook") return <NotebookViewer {...props} />;
  if (kind === "patch") return <PatchViewer {...props} />;
  if (kind === "pdf") return <PdfViewer {...props} />;
  if (kind === "docx") return <DocxViewer {...props} />;
  if (kind === "pptx") return <PptxViewer {...props} />;
  if (kind === "xlsx") return <XlsxViewer {...props} />;
  if (kind === "zip") return <ZipViewer {...props} />;
  if (kind === "video" || kind === "audio") return <MediaViewer {...props} />;
  return <CodeViewer {...props} />;
}
