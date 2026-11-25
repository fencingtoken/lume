import { AlertTriangle, Binary, ExternalLink, FileText, FileWarning, Link2, RefreshCw } from "lucide-react";
import type { FileContent } from "@/types";
import { useT } from "@/i18n";
import { formatBytes } from "@/lib/format";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";

interface CodeErrorStateProps {
  path: string;
  error: string | null;
  onRetry: () => void;
  onOpenExternal: () => void;
}

/** The file could not be read. */
export function CodeErrorState({ path, error, onRetry, onOpenExternal }: CodeErrorStateProps) {
  const t = useT();
  return (
    <div className="code-state">
      <EmptyState
        icon={AlertTriangle}
        title={t("code.error")}
        description={error ?? undefined}
        action={
          <div className="code-state__actions">
            <Button size="sm" variant="soft" onClick={onRetry}>
              <RefreshCw size={13} />
              {t("code.retry")}
            </Button>
            {path ? (
              <Button size="sm" variant="ghost" onClick={onOpenExternal}>
                <ExternalLink size={13} />
                {t("code.openExternal")}
              </Button>
            ) : null}
          </div>
        }
      />
    </div>
  );
}

interface CodeFileStateProps {
  content: FileContent;
  onOpenExternal: () => void;
  onCopyPath: () => void;
}

/** A loaded file the editor does not show: binary, empty or unsupported. */
export function CodeFileState({ content, onOpenExternal, onCopyPath }: CodeFileStateProps) {
  const t = useT();
  if (content.kind === "binary") {
    return (
      <div className="code-state">
        <EmptyState
          icon={Binary}
          title={t("code.binaryFile")}
          description={t("code.binaryFileDesc", { size: formatBytes(content.size) })}
          action={
            <div className="code-state__actions">
              <Button size="sm" variant="soft" onClick={onOpenExternal}>
                <ExternalLink size={13} />
                {t("code.openExternal")}
              </Button>
              <Button size="sm" variant="ghost" onClick={onCopyPath}>
                <Link2 size={13} />
                {t("code.copyPath")}
              </Button>
            </div>
          }
        />
      </div>
    );
  }
  if (content.kind === "text") {
    return (
      <div className="code-state">
        <EmptyState
          icon={FileText}
          title={t("code.emptyFile")}
          description={t("code.emptyFileDesc")}
          action={
            <Button size="sm" variant="ghost" onClick={onCopyPath}>
              <Link2 size={13} />
              {t("code.copyPath")}
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <div className="code-state">
      <EmptyState
        icon={FileWarning}
        title={t("code.unsupported")}
        description={t("code.unsupportedDesc")}
        action={
          <Button size="sm" variant="soft" onClick={onOpenExternal}>
            <ExternalLink size={13} />
            {t("code.openExternal")}
          </Button>
        }
      />
    </div>
  );
}
