import { AlertTriangle, Binary, ExternalLink, FileText, FileWarning, RefreshCw } from "lucide-react";
import type { FileContent } from "@/types";
import { useT } from "@/i18n";
import { formatBytes } from "@/lib/format";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { LineIcon } from "@/ui/icon";
import { ACTION_ICON } from "@/ui/actionIcons";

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
              <LineIcon icon={RefreshCw} size={14} />
              {t("code.retry")}
            </Button>
            {path ? (
              <Button size="sm" variant="ghost" onClick={onOpenExternal}>
                <LineIcon icon={ExternalLink} size={14} />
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
                <LineIcon icon={ExternalLink} size={14} />
                {t("code.openExternal")}
              </Button>
              <Button size="sm" variant="ghost" onClick={onCopyPath}>
                <LineIcon icon={ACTION_ICON.copyPath} size={14} />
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
              <LineIcon icon={ACTION_ICON.copyPath} size={14} />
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
            <LineIcon icon={ExternalLink} size={14} />
            {t("code.openExternal")}
          </Button>
        }
      />
    </div>
  );
}
