import type { Tab, Workspace } from "@/types";
import { viewerKindForPath } from "@/lib/language";
import { CodeViewer } from "./code/CodeViewer";
import { ImageViewer } from "./image/ImageViewer";
import { HtmlPreview } from "./html/HtmlPreview";
import { MarkdownViewer } from "./markdown/MarkdownViewer";
import { NotebookViewer } from "./notebook/NotebookViewer";
import { DiffViewer } from "@/features/git/DiffViewer";
import { CommitView } from "@/features/git/CommitView";
import { PatchViewer } from "@/features/git/PatchViewer";
import { FileWarning, ExternalLink } from "lucide-react";
import { useT } from "@/i18n";
import { openPath } from "@/lib/ipc";

interface ViewerPaneProps {
  tab: Tab;
  workspace: Workspace;
}

export function ViewerPane({ tab, workspace }: ViewerPaneProps) {
  const t = useT();
  const props = { tab, workspace, active: true };

  if (tab.target.kind === "git-diff") return <DiffViewer {...props} />;
  if (tab.target.kind === "commit") return <CommitView {...props} />;

  const kind = viewerKindForPath(tab.target.path);
  if (kind === "markdown") return <MarkdownViewer {...props} />;
  if (kind === "image") return <ImageViewer {...props} />;
  if (kind === "html") return <HtmlPreview {...props} />;
  if (kind === "notebook") return <NotebookViewer {...props} />;
  if (kind === "patch") return <PatchViewer {...props} />;
  if (kind === "pdf") {
    return (
      <div className="viewer-notice">
        <span className="viewer-notice__icon">
          <FileWarning size={22} />
        </span>
        <h3>{t("code.unsupported")}</h3>
        <p>{t("code.unsupportedDesc")}</p>
        <button type="button" className="lm-btn lm-btn--soft" onClick={() => void openPath(tab.target.kind === "file" ? tab.target.path : "")}>
          <ExternalLink size={14} />
          {t("code.openExternal")}
        </button>
      </div>
    );
  }
  return <CodeViewer {...props} />;
}
