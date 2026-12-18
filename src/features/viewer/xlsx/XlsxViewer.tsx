import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, FileSpreadsheet, FileWarning, RefreshCw, Search, Table2 } from "lucide-react";
import { FloatingFindCard } from "@/ui/FloatingFindCard";
import { useDomFind } from "../shared/useDomFind";
import { useViewerFindTrigger } from "../shared/useViewerFindTrigger";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { formatBytes } from "@/lib/format";
import { openPath } from "@/lib/ipc";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { useBinaryFile } from "../shared/useBinaryFile";
import { XlsxGrid } from "./XlsxGrid";
import { XlsxSheetBar } from "./XlsxSheetBar";
import { PARSE_ROW_LIMIT, useWorkbook } from "./useWorkbook";
import "../shared/office.css";
import "./xlsx.css";
import { LineIcon } from "@/ui/icon";
import { shortcut } from "@/lib/platform";

/** Above this size the workbook warning is worth the extra chrome. */
const LARGE_FILE_BYTES = 6 * 1024 * 1024;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function XlsxViewer({ tab }: ViewerProps) {
  const t = useT();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const file = useBinaryFile(path);
  const bytes = file.status === "ready" ? file.bytes : null;
  const state = useWorkbook(bytes);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const gridWrapRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const sheets = state.kind === "ready" ? state.sheets : [];
  const ready = state.kind === "ready" && sheets.length > 0;
  const activeSheet = ready ? sheets[clamp(activeIndex, 0, sheets.length - 1)] : null;
  // A parse-limited sheet with no cells in the parsed window has a message
  // state instead of a grid; search follows what is actually rendered.
  const hasGrid = Boolean(activeSheet && !activeSheet.isEmpty && activeSheet.renderedRows > 0);
  const domFind = useDomFind({
    contentRef: gridWrapRef,
    scrollerRef: stageRef,
    revision: activeSheet,
    enabled: hasGrid,
  });
  useViewerFindTrigger(rootRef, domFind.openFind, hasGrid);
  const fileSize = file.status === "ready" ? file.size : null;
  const largeFile = fileSize !== null && fileSize > LARGE_FILE_BYTES;

  // A freshly parsed workbook opens on its first sheet, scrolled to the top.
  useEffect(() => {
    if (state.kind !== "ready") return;
    setActiveIndex(0);
    stageRef.current?.scrollTo({ top: 0, left: 0 });
  }, [state]);

  const selectSheet = useCallback((index: number) => {
    setActiveIndex(index);
    stageRef.current?.scrollTo({ top: 0, left: 0 });
  }, []);

  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);
  const retry = useCallback(() => file.reload(), [file]);

  const fileError = file.status === "error" ? file.error : null;
  const parseError = state.kind === "error" ? state.message : null;
  const errorMessage = fileError ?? parseError;
  const errorTitle = fileError ? t("office.xlsx.error") : t("office.xlsx.parseError");
  const pending = !errorMessage && !ready;

  const meta = ready
    ? t("office.xlsx.sheets", { n: sheets.length }) + (fileSize !== null ? " · " + formatBytes(fileSize) : "")
    : null;

  let body = null;
  const sheetTruncated = Boolean(hasGrid && activeSheet && (activeSheet.truncatedRows || activeSheet.truncatedCols));
  if (errorMessage) {
    body = (
      <div className="office-state" role="alert">
        <div className="office-state__icon" aria-hidden="true">
          <LineIcon icon={FileWarning} size={20} />
        </div>
        <div className="office-state__title">{errorTitle}</div>
        <div className="office-state__detail">{errorMessage}</div>
        <div className="office-state__actions">
          <Button size="sm" variant="soft" onClick={retry}>
            <LineIcon icon={RefreshCw} size={14} />
            {t("common.retry")}
          </Button>
          <Button size="sm" variant="ghost" onClick={openDefaultApp}>
            <LineIcon icon={ExternalLink} size={14} />
            {t("office.xlsx.openExternal")}
          </Button>
        </div>
      </div>
    );
  } else if (pending) {
    body = (
      <div className="office-state" role="status">
        <Spinner size={16} />
        <div className="office-state__detail">{t("office.xlsx.loading")}</div>
      </div>
    );
  } else if (activeSheet) {
    body = activeSheet.isEmpty ? (
      <div className="office-state" role="status">
        <div className="office-state__icon" aria-hidden="true">
          <LineIcon icon={Table2} size={20} />
        </div>
        <div className="office-state__title">{t("office.xlsx.empty")}</div>
      </div>
    ) : !hasGrid ? (
      <div className="office-state" role="status">
        <div className="office-state__icon" aria-hidden="true">
          <LineIcon icon={Table2} size={20} />
        </div>
        <div className="office-state__title">{t("office.xlsx.limitTitle")}</div>
        <div className="office-state__detail">
          {t("office.xlsx.limitDesc", {
            rows: activeSheet.rows,
            cols: activeSheet.cols,
            limit: PARSE_ROW_LIMIT,
          })}
        </div>
        <div className="office-state__actions">
          <Button size="sm" variant="ghost" onClick={openDefaultApp}>
            <LineIcon icon={ExternalLink} size={14} />
            {t("office.xlsx.openExternal")}
          </Button>
        </div>
      </div>
    ) : (
      <div ref={gridWrapRef} className="xlsx-grid-wrap">
        <XlsxGrid sheet={activeSheet} />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="office-root xlsx-root" style={{ position: "relative" }}>
      <div className="office-toolbar xlsx-toolbar" role="toolbar" aria-label={t("office.xlsx.title")}>
        <div className="office-toolbar__title">
          <LineIcon icon={FileSpreadsheet} size={14} className="xlsx-toolbar__icon" aria-hidden="true" />
          <span className="office-toolbar__name" title={tab.title}>
            {tab.title}
          </span>
          {meta ? <span className="office-toolbar__meta">{meta}</span> : null}
        </div>
        <div className="office-toolbar__spacer" />
        {hasGrid ? (
          <IconButton
            icon={Search}
            size="sm"
            label={t("code.find")}
            tip={t("code.find") + " · " + shortcut("mod+f")}
            active={domFind.open}
            onClick={domFind.openFind}
          />
        ) : null}
        <IconButton
          icon={ExternalLink}
          size="sm"
          label={t("office.xlsx.openExternal")}
          tip={t("office.xlsx.openExternal")}
          onClick={openDefaultApp}
        />
      </div>

      {domFind.open ? (
        <FloatingFindCard
          query={domFind.query}
          options={domFind.options}
          current={domFind.current}
          total={domFind.total}
          capped={domFind.capped}
          invalid={domFind.invalid}
          focusToken={domFind.focusToken}
          onQueryChange={domFind.setQuery}
          onOptionsChange={domFind.setOptions}
          onNext={domFind.nextMatch}
          onPrev={domFind.prevMatch}
          onClose={domFind.closeFind}
        />
      ) : null}
      {ready ? (
        <XlsxSheetBar sheets={sheets} activeIndex={activeIndex} fileSize={fileSize} onSelect={selectSheet} />
      ) : null}

      {ready && (largeFile || sheetTruncated) ? (
        <div className="xlsx-notices">
          {largeFile && fileSize !== null ? (
            <div className="xlsx-notice" role="status">
              <LineIcon icon={FileWarning} size={14} aria-hidden="true" />
              <span className="xlsx-notice__title">{t("office.xlsx.large")}</span>
              <span className="xlsx-notice__detail">{t("office.xlsx.largeDesc", { size: (fileSize / (1024 * 1024)).toFixed(1) + " MB" })}</span>
            </div>
          ) : null}
          {sheetTruncated && activeSheet ? (
            <div className="xlsx-notice" role="status">
              <LineIcon icon={Table2} size={14} aria-hidden="true" />
              <span>
                {activeSheet.parseLimited
                  ? t("office.xlsx.parseLimited", {
                      limit: PARSE_ROW_LIMIT,
                      shown: activeSheet.renderedRows,
                      total: activeSheet.rows,
                    })
                  : t("office.xlsx.truncated", { n: activeSheet.renderedRows })}
              </span>
              {activeSheet.truncatedCols ? (
                <span className="xlsx-notice__detail">
                  {activeSheet.renderedCols} / {activeSheet.cols}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        ref={stageRef}
        className="office-stage xlsx-stage"
        tabIndex={0}
        role="region"
        aria-label={t("office.xlsx.title")}
        aria-busy={pending || undefined}
      >
        {body}
      </div>
    </div>
  );
}
