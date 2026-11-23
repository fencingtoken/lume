import type { Tab, Workspace } from "@/types";
import { viewerKindForPath } from "@/lib/language";
import { CodeViewer } from "./code/CodeViewer";
import { ImageViewer } from "./image/ImageViewer";
import { HtmlPreview } from "./html/HtmlPreview";
import { MarkdownViewer } from "./markdown/MarkdownViewer";
import { NotebookViewer } from "./notebook/NotebookViewer";
import { PdfViewer } from "./office/PdfViewer";
import { DocxViewer } from "./office/DocxViewer";
import { PptxViewer } from "./office/PptxViewer";
import { XlsxViewer } from "./office/XlsxViewer";
import { ZipViewer } from "./office/ZipViewer";
import { MediaViewer } from "./media/MediaViewer";
import { DiffViewer } from "@/features/git/DiffViewer";
import { CommitView } from "@/features/git/CommitView";
import { PatchViewer } from "@/features/git/PatchViewer";

interface ViewerPaneProps {
  tab: Tab;
  workspace: Workspace;
}

export function ViewerPane({ tab, workspace }: ViewerPaneProps) {
  const props = { tab, workspace, active: true };

  if (tab.target.kind === "git-diff") return <DiffViewer {...props} />;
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
