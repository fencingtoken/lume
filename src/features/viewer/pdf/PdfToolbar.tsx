import { useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, FileText, Maximize2, Minus, Plus, Scan, Search } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { LineIcon } from "@/ui/icon";
import { shortcut } from "@/lib/platform";

interface PdfToolbarProps {
  title: string;
  meta: string | null;
  numPages: number;
  currentPage: number;
  scale: number;
  zoomMode: "fit" | "actual" | "custom";
  ready: boolean;
  onGoToPage: (page: number) => void;
  onPrev: () => void;
  onNext: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitWidth: () => void;
  findOpen?: boolean;
  onFind?: () => void;
  onActualSize: () => void;
  onOpenExternal: () => void;
}

/**
 * Quiet document toolbar: identity on the left, reading controls on the right.
 * Navigation and zoom only appear once the document is actually readable.
 */
export function PdfToolbar({
  title,
  meta,
  numPages,
  currentPage,
  scale,
  zoomMode,
  ready,
  onGoToPage,
  onPrev,
  onNext,
  onZoomIn,
  onZoomOut,
  onFitWidth,
  findOpen,
  onFind,
  onActualSize,
  onOpenExternal,
}: PdfToolbarProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  // null means "follow the current page"; a string means the user is typing.
  const [draft, setDraft] = useState<string | null>(null);

  const value = draft ?? String(currentPage);
  const percentage = Math.round(scale * 100);

  function commit(next: string | null) {
    const parsed = Number.parseInt((next ?? "").trim(), 10);
    setDraft(null);
    if (!Number.isFinite(parsed) || numPages === 0) return;
    const page = Math.min(numPages, Math.max(1, parsed));
    if (page !== currentPage) onGoToPage(page);
  }

  return (
    <div className="office-toolbar pdf-toolbar" role="toolbar" aria-label={t("office.pdf.title")}>
      <div className="office-toolbar__title">
        <LineIcon icon={FileText} size={14} className="pdf-toolbar__icon" aria-hidden="true" />
        <span className="office-toolbar__name" title={title}>
          {title}
        </span>
        {meta ? <span className="office-toolbar__meta">{meta}</span> : null}
      </div>

      <div className="office-toolbar__spacer" />

      {ready ? (
        <>
          <div className="pdf-toolbar__group">
            <IconButton
              icon={ChevronLeft}
              size="sm"
              label={t("office.pdf.prev")}
              tip={t("office.pdf.prev")}
              disabled={currentPage <= 1}
              onClick={onPrev}
            />
            <form
              className="pdf-pagebox"
              onSubmit={(event) => {
                event.preventDefault();
                commit(draft ?? String(currentPage));
                inputRef.current?.blur();
              }}
            >
              <input
                ref={inputRef}
                className="pdf-pagebox__input"
                value={value}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                aria-label={t("office.pdf.pageInput")}
                title={t("office.pdf.page", { n: currentPage, total: numPages })}
                onFocus={(event) => {
                  setDraft(String(currentPage));
                  event.currentTarget.select();
                }}
                onChange={(event) => {
                  const next = event.currentTarget.value.replace(/[^0-9]/g, "").slice(0, 5);
                  setDraft(next);
                }}
                onBlur={() => commit(draft)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setDraft(null);
                    event.currentTarget.blur();
                  } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                    event.preventDefault();
                    const step = event.key === "ArrowUp" ? -1 : 1;
                    commit(String(Math.min(numPages, Math.max(1, currentPage + step))));
                  }
                }}
              />
              <span className="pdf-pagebox__total" aria-hidden="true">
                / {numPages}
              </span>
            </form>
            <IconButton
              icon={ChevronRight}
              size="sm"
              label={t("office.pdf.next")}
              tip={t("office.pdf.next")}
              disabled={currentPage >= numPages}
              onClick={onNext}
            />
          </div>

          <span className="pdf-sep" aria-hidden="true" />

          <div className="pdf-toolbar__group">
            <IconButton
              icon={Minus}
              size="sm"
              label={t("office.pdf.zoomOut")}
              tip={t("office.pdf.zoomOut")}
              disabled={scale <= 0.16}
              onClick={onZoomOut}
            />
            <span className="pdf-toolbar__pct" aria-live="polite">
              {percentage}%
            </span>
            <IconButton
              icon={Plus}
              size="sm"
              label={t("office.pdf.zoomIn")}
              tip={t("office.pdf.zoomIn")}
              disabled={scale >= 4.9}
              onClick={onZoomIn}
            />
            <IconButton
              icon={Maximize2}
              size="sm"
              label={t("office.pdf.fitWidth")}
              tip={t("office.pdf.fitWidth")}
              active={zoomMode === "fit"}
              onClick={onFitWidth}
            />
            <IconButton
              icon={Scan}
              size="sm"
              label={t("office.pdf.actualSize")}
              tip={t("office.pdf.actualSize")}
              active={zoomMode === "actual"}
              onClick={onActualSize}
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
          <span className="pdf-sep" aria-hidden="true" />
        </>
      ) : null}

      <IconButton
        icon={ExternalLink}
        size="sm"
        label={t("office.pdf.openExternal")}
        tip={t("office.pdf.openExternal")}
        onClick={onOpenExternal}
      />
    </div>
  );
}
