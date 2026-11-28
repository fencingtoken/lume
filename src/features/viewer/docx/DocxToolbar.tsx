import { ExternalLink, FileText, Maximize2, Minus, Plus, Search } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { LineIcon } from "@/ui/icon";
import { shortcut } from "@/lib/platform";

interface DocxToolbarProps {
  title: string;
  meta: string | null;
  currentPage: number;
  totalPages: number;
  scale: number;
  zoomMode: "fit" | "custom";
  ready: boolean;
  onZoomIn: () => void;
  onZoomOut: () => void;
  findOpen?: boolean;
  onFind?: () => void;
  onFitWidth: () => void;
  onOpenExternal: () => void;
}

/**
 * Word preview toolbar. The page indicator and zoom controls are only mounted
 * once a document has been laid out, so loading never shows placeholder dashes.
 */
export function DocxToolbar({
  title,
  meta,
  currentPage,
  totalPages,
  scale,
  zoomMode,
  ready,
  onZoomIn,
  onZoomOut,
  findOpen,
  onFind,
  onFitWidth,
  onOpenExternal,
}: DocxToolbarProps) {
  const t = useT();
  const percentage = Math.round(scale * 100);

  return (
    <div className="office-toolbar docx-toolbar" role="toolbar" aria-label={t("office.docx.title")}>
      <div className="office-toolbar__title">
        <LineIcon icon={FileText} size={14} className="docx-toolbar__icon" aria-hidden="true" />
        <span className="office-toolbar__name" title={title}>
          {title}
        </span>
        {meta ? <span className="office-toolbar__meta">{meta}</span> : null}
      </div>

      <div className="office-toolbar__spacer" />

      {ready ? (
        <>
          <span className="docx-pagecount" aria-live="polite" title={t("office.docx.pages", { n: totalPages })}>
            {currentPage} / {totalPages}
          </span>

          <span className="docx-sep" aria-hidden="true" />

          <div className="docx-toolbar__group">
            <IconButton
              icon={Minus}
              size="sm"
              label={t("office.docx.zoomOut")}
              tip={t("office.docx.zoomOut")}
              disabled={scale <= 0.41}
              onClick={onZoomOut}
            />
            <span className="docx-toolbar__pct" aria-live="polite">
              {percentage}%
            </span>
            <IconButton
              icon={Plus}
              size="sm"
              label={t("office.docx.zoomIn")}
              tip={t("office.docx.zoomIn")}
              disabled={scale >= 2.9}
              onClick={onZoomIn}
            />
            <IconButton
              icon={Maximize2}
              size="sm"
              label={t("office.docx.fitWidth")}
              tip={t("office.docx.fitWidth")}
              active={zoomMode === "fit"}
              onClick={onFitWidth}
            />
          </div>

          {onFind ? (
            <IconButton
              icon={Search}
              size="sm"
              label={t("code.find")}
              tip={t("code.find") + " · " + shortcut("mod+f")}
              active={findOpen}
              onClick={onFind}
            />
          ) : null}
          <span className="docx-sep" aria-hidden="true" />
        </>
      ) : null}

      <IconButton
        icon={ExternalLink}
        size="sm"
        label={t("office.docx.openExternal")}
        tip={t("office.docx.openExternal")}
        onClick={onOpenExternal}
      />
    </div>
  );
}
