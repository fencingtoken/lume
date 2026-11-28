import { AlertTriangle, ExternalLink, FileWarning, RefreshCw, X } from "lucide-react";
import type { FileContent, ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { formatBytes } from "@/lib/format";
import { useAppStore } from "@/store/appStore";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import type { FileSave } from "./useFileSave";
import { LineIcon } from "@/ui/icon";

interface CodeNoticesProps {
  tab: ViewerProps["tab"];
  status: "loading" | "ready" | "error";
  content: FileContent | null;
  editable: boolean;
  save: FileSave;
  onOpenExternal: () => void;
}

/** Large-file notice, save / conflict / external-change banners, encoding note. */
export function CodeNotices({ tab, status, content, editable, save, onOpenExternal }: CodeNoticesProps) {
  const t = useT();
  return (
    <>
      {status === "ready" && content?.truncated ? (
        <div className="code-notice">
          <LineIcon icon={FileWarning} size={16} className="code-notice__icon" />
          <div className="code-notice__text">
            <span className="code-notice__title">{t("code.largeFile")}</span>
            <span className="code-notice__desc">
              {t("code.largeFileDesc", {
                size: formatBytes(content.size),
                // UTF-8 bytes, not characters: CJK text is 3 bytes a character.
                shown: formatBytes(new TextEncoder().encode(content.content ?? "").length),
              })}
            </span>
          </div>
          <Button size="sm" variant="ghost" onClick={onOpenExternal}>
            <LineIcon icon={ExternalLink} size={14} />
            {t("code.openExternal")}
          </Button>
        </div>
      ) : null}

      {save.conflict ? (
        <div className="code-banner is-conflict" role="alert">
          <LineIcon icon={AlertTriangle} size={16} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__title">{t("edit.saveConflict")}</span>
            <span className="code-banner__desc">{save.error ?? t("edit.conflictDesc")}</span>
          </div>
          <div className="code-banner__actions">
            <Button size="sm" variant="soft" onClick={() => void save.reload()}>
              <LineIcon icon={RefreshCw} size={14} />
              {t("edit.reload")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void save.save(true)}>
              {t("edit.overwrite")}
            </Button>
            <IconButton
              icon={X}
              size="sm"
              label={t("edit.keepEditing")}
              tip={t("edit.keepEditing")}
              onClick={save.dismiss}
            />
          </div>
        </div>
      ) : save.phase === "error" ? (
        <div className="code-banner is-error" role="alert">
          <LineIcon icon={AlertTriangle} size={16} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__title">{t("edit.saveFailed")}</span>
            <span className="code-banner__desc">{save.error}</span>
          </div>
          <div className="code-banner__actions">
            <Button size="sm" variant="ghost" onClick={() => void save.save()}>
              {t("common.retry")}
            </Button>
            <IconButton
              icon={X}
              size="sm"
              label={t("common.close")}
              tip={t("common.close")}
              onClick={save.dismiss}
            />
          </div>
        </div>
      ) : editable && tab.externalChange && tab.dirty ? (
        <div className="code-banner is-stale" role="status">
          <LineIcon icon={RefreshCw} size={16} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__title">{t("edit.externalChanged")}</span>
            <span className="code-banner__desc">{t("edit.externalChangedDesc")}</span>
          </div>
          <div className="code-banner__actions">
            <Button size="sm" variant="soft" onClick={() => void save.reload()}>
              {t("edit.reload")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => useAppStore.getState().setTabExternalChange(tab.id, false)}
            >
              {t("edit.keepEditing")}
            </Button>
          </div>
        </div>
      ) : null}

      {status === "ready" && content?.kind === "text" && !editable && content.encoding !== "UTF-8" ? (
        <div className="code-banner is-info" role="note">
          <LineIcon icon={FileWarning} size={16} className="code-banner__icon" />
          <div className="code-banner__text">
            <span className="code-banner__desc">{t("edit.readOnlyEncoding")}</span>
          </div>
        </div>
      ) : null}
    </>
  );
}
