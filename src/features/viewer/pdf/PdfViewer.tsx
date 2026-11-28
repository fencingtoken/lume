import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ExternalLink, FileWarning, Lock, RefreshCw } from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { fileUrl, openPath } from "@/lib/ipc";
import { isTauri } from "@/lib/platform";
import { formatBytes } from "@/lib/format";
import { isZoomKey } from "@/lib/uiZoom";
import { Button } from "@/ui/Button";
import { Spinner } from "@/ui/Spinner";
import { useBinaryFile } from "../shared/useBinaryFile";
import { PdfPage } from "./PdfPage";
import type { PdfSource } from "./pdfSource";
import { PdfToolbar } from "./PdfToolbar";
import { usePdfFind } from "./usePdfFind";
import { usePdfOutline } from "./usePdfOutline";
import { FloatingFindCard } from "@/ui/FloatingFindCard";
import { useViewerFindTrigger } from "../shared/useViewerFindTrigger";
import { usePdfDocument } from "./usePdfDocument";
import "../shared/office.css";
import "./pdf.css";
import { LineIcon } from "@/ui/icon";

type ZoomMode = "fit" | "actual" | "custom";

const MIN_SCALE = 0.15;
const MAX_SCALE = 5;
const MAX_FIT_SCALE = 2.5;
/** Horizontal breathing room around the page when fitting to width. */
const FIT_PADDING = 44;
const ZOOM_STEP = 1.25;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function prefersReducedMotion(): boolean {
  return document.documentElement.dataset.reduceMotion === "true";
}

interface PasswordPromptProps {
  incorrect: boolean;
  fileName: string;
  onSubmit: (password: string) => void;
}

function PasswordPrompt({ incorrect, fileName, onSubmit }: PasswordPromptProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <form
      className="office-state pdf-password"
      onSubmit={(event) => {
        event.preventDefault();
        if (!value) {
          inputRef.current?.focus();
          return;
        }
        const next = value;
        setValue("");
        onSubmit(next);
      }}
    >
      <div className="office-state__icon" aria-hidden="true">
        <LineIcon icon={Lock} size={20} />
      </div>
      <div className="office-state__title">{t("office.pdf.password")}</div>
      <div className="office-state__detail">{fileName}</div>
      <div className="pdf-password__row">
        <input
          ref={inputRef}
          className="pdf-password__input"
          type="password"
          value={value}
          placeholder="••••••••"
          autoComplete="off"
          spellCheck={false}
          aria-label={t("office.pdf.password")}
          aria-invalid={incorrect || undefined}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        <Button type="submit" size="sm" variant="soft" disabled={!value}>
          {t("common.confirm")}
        </Button>
      </div>
    </form>
  );
}

export function PdfViewer({ tab }: ViewerProps) {
  const t = useT();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  // In the app pdf.js reads lume:// ranges on demand; the browser mock only
  // has the IPC read, so it keeps loading the bytes up front.
  const file = useBinaryFile(isTauri ? null : path);
  const bytes = file.status === "ready" ? file.bytes : null;
  const [attempt, setAttempt] = useState(0);
  const source = useMemo<PdfSource | null>(() => {
    if (isTauri) return path ? { kind: "url", url: fileUrl(path), attempt } : null;
    return bytes ? { kind: "bytes", bytes } : null;
  }, [path, bytes, attempt]);
  const { state: load, submitPassword } = usePdfDocument(source);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageNodes = useRef(new Map<number, HTMLDivElement>());
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit");
  const [customScale, setCustomScale] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);

  const ready = load.kind === "ready";
  // Pages mount only once the stage has a width to fit them to.
  const showPages = ready && stageSize.width > 0;
  const pdfFind = usePdfFind(load.kind === "ready" ? load.doc : null, stageRef, pageNodes);
  useViewerFindTrigger(rootRef, pdfFind.openFind, showPages);
  const totalPages = ready ? load.numPages : 0;
  const baseWidth = ready ? load.baseWidth : 0;
  const baseHeight = ready ? load.baseHeight : 0;
  const fileSize = load.kind === "ready" ? load.byteLength : null;

  const fitScale =
    baseWidth > 0 && stageSize.width > 0
      ? clamp((stageSize.width - FIT_PADDING * 2) / baseWidth, MIN_SCALE, MAX_FIT_SCALE)
      : 1;
  const scale = zoomMode === "fit" ? fitScale : zoomMode === "actual" ? 1 : customScale;

  // Measure the stage before paint so the first page frame is already fitted.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      setStageSize((previous) => {
        const next = { width: stage.clientWidth, height: stage.clientHeight };
        return previous.width === next.width && previous.height === next.height ? previous : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // A new document starts at page one and fits the width.
  useEffect(() => {
    if (load.kind !== "ready") return;
    setCurrentPage(1);
    setZoomMode("fit");
    stageRef.current?.scrollTo({ top: 0 });
  }, [load]);

  const registerNode = useCallback((page: number, node: HTMLDivElement | null) => {
    if (node) pageNodes.current.set(page, node);
    else pageNodes.current.delete(page);
  }, []);

  const goToPage = useCallback(
    (page: number) => {
      if (totalPages === 0) return;
      const target = clamp(Math.round(page), 1, totalPages);
      setCurrentPage(target);
      const stage = stageRef.current;
      const node = pageNodes.current.get(target);
      if (!stage || !node) return;
      const stageRect = stage.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const top = stage.scrollTop + (nodeRect.top - stageRect.top) - 10;
      stage.scrollTo({ top: Math.max(0, top), behavior: prefersReducedMotion() ? "auto" : "smooth" });
    },
    [totalPages],
  );

  usePdfOutline(tab.id, load.kind === "ready" ? load.doc : null, currentPage, goToPage);

  const zoomIn = useCallback(() => {
    setZoomMode("custom");
    setCustomScale(clamp(scale * ZOOM_STEP, MIN_SCALE, MAX_SCALE));
  }, [scale]);

  const zoomOut = useCallback(() => {
    setZoomMode("custom");
    setCustomScale(clamp(scale / ZOOM_STEP, MIN_SCALE, MAX_SCALE));
  }, [scale]);

  const fitWidth = useCallback(() => setZoomMode("fit"), []);
  const actualSize = useCallback(() => setZoomMode("actual"), []);
  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);

  const retry = useCallback(() => {
    if (isTauri) setAttempt((value) => value + 1);
    else file.reload();
  }, [file]);

  // Which page owns the middle of the viewport? Drives the page indicator.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !showPages) return;
    const ratios = new Map<number, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const page = Number((entry.target as HTMLElement).dataset.page ?? 0);
          if (!page) continue;
          if (entry.isIntersecting && entry.intersectionRatio > 0) ratios.set(page, entry.intersectionRatio);
          else ratios.delete(page);
        }
        let best = 0;
        let bestRatio = 0;
        ratios.forEach((ratio, page) => {
          if (ratio > bestRatio) {
            bestRatio = ratio;
            best = page;
          }
        });
        if (best > 0) setCurrentPage(best);
      },
      { root: stage, rootMargin: "-42% 0px -42% 0px", threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    pageNodes.current.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [showPages, totalPages]);

  // Keep the page you are reading anchored when zooming or resizing.
  const scaleRef = useRef(scale);
  useEffect(() => {
    if (scaleRef.current === scale) return;
    scaleRef.current = scale;
    if (currentPage <= 1) return;
    let frame = 0;
    const anchor = () => {
      const stage = stageRef.current;
      const node = pageNodes.current.get(currentPage);
      if (!stage || !node) return;
      const stageRect = stage.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      stage.scrollTop = stage.scrollTop + (nodeRect.top - stageRect.top) - 10;
    };
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(anchor);
    });
    return () => cancelAnimationFrame(frame);
  }, [scale, currentPage]);

  function onStageKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.altKey) return;
    // ⌘= / ⌘- / ⌘0 zoom the page while it has focus, not the interface.
    if ((event.metaKey || event.ctrlKey) && !isZoomKey(event.key)) return;
    const target = event.target as HTMLElement;
    if (target !== event.currentTarget && target.closest("input, textarea, button, a, [contenteditable='true']")) return;
    if (!ready) return;
    switch (event.key) {
      case "+":
      case "=":
        event.preventDefault();
        zoomIn();
        break;
      case "-":
        event.preventDefault();
        zoomOut();
        break;
      case "0":
        event.preventDefault();
        fitWidth();
        break;
      case "1":
        event.preventDefault();
        actualSize();
        break;
      case "PageDown":
        event.preventDefault();
        goToPage(currentPage + 1);
        break;
      case "PageUp":
        event.preventDefault();
        goToPage(currentPage - 1);
        break;
      default:
        break;
    }
  }

  const meta =
    ready && fileSize !== null
      ? t("office.pdf.pages", { n: totalPages }) + " · " + formatBytes(fileSize)
      : ready
        ? t("office.pdf.pages", { n: totalPages })
        : null;

  const fileError = file.status === "error" ? file.error : null;
  const loadError = load.kind === "error" ? load.message : null;
  const errorMessage = fileError ?? loadError;
  const loading = !errorMessage && !showPages && load.kind !== "password";

  let stageBody: ReactNode = null;
  if (errorMessage) {
    stageBody = (
      <div className="office-state" role="alert">
        <div className="office-state__icon" aria-hidden="true">
          <LineIcon icon={FileWarning} size={20} />
        </div>
        <div className="office-state__title">{t("office.pdf.error")}</div>
        <div className="office-state__detail">{errorMessage}</div>
        <div className="office-state__actions">
          <Button size="sm" variant="soft" onClick={retry}>
            <LineIcon icon={RefreshCw} size={14} />
            {t("common.retry")}
          </Button>
          <Button size="sm" variant="ghost" onClick={openDefaultApp}>
            <LineIcon icon={ExternalLink} size={14} />
            {t("office.pdf.openExternal")}
          </Button>
        </div>
      </div>
    );
  } else if (load.kind === "password") {
    stageBody = <PasswordPrompt incorrect={load.incorrect} fileName={tab.title} onSubmit={submitPassword} />;
  } else if (load.kind === "ready" && showPages) {
    stageBody = (
      <div className="pdf-pages">
        {Array.from({ length: load.numPages }, (_, index) => {
          const pageNumber = index + 1;
          return (
            <PdfPage
              key={pageNumber}
              doc={load.doc}
              pageNumber={pageNumber}
              scale={scale}
              root={stageRef.current}
              label={t("office.pdf.page", { n: pageNumber, total: load.numPages })}
              errorLabel={t("office.pdf.error")}
              estimateWidth={baseWidth * scale}
              estimateHeight={baseHeight * scale}
              eagerMeasure={load.numPages <= 100}
              highlights={pdfFind.byPage.get(pageNumber)}
              registerNode={registerNode}
            />
          );
        })}
      </div>
    );
  } else {
    stageBody = (
      <div className="office-state" role="status">
        <Spinner size={16} />
        <div className="office-state__detail">{t("office.pdf.loading")}</div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="office-root pdf-root" style={{ position: "relative" }}>
      <PdfToolbar
        title={tab.title}
        meta={meta}
        numPages={totalPages}
        currentPage={currentPage}
        scale={scale}
        zoomMode={zoomMode}
        ready={ready}
        onGoToPage={goToPage}
        onPrev={() => goToPage(currentPage - 1)}
        onNext={() => goToPage(currentPage + 1)}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onFitWidth={fitWidth}
        findOpen={pdfFind.open}
        onFind={pdfFind.openFind}
        onActualSize={actualSize}
        onOpenExternal={openDefaultApp}
      />
      {pdfFind.open ? (
        <FloatingFindCard
          query={pdfFind.query}
          options={pdfFind.options}
          current={pdfFind.current}
          total={pdfFind.total}
          capped={pdfFind.capped}
          invalid={pdfFind.invalid}
          focusToken={pdfFind.focusToken}
          onQueryChange={pdfFind.setQuery}
          onOptionsChange={pdfFind.setOptions}
          onNext={pdfFind.nextMatch}
          onPrev={pdfFind.prevMatch}
          onClose={pdfFind.closeFind}
        />
      ) : null}

      <div
        ref={stageRef}
        className="office-stage pdf-stage"
        tabIndex={0}
        role="region"
        aria-label={t("office.pdf.title")}
        aria-busy={loading || undefined}
        onKeyDown={onStageKeyDown}
      >
        {stageBody}
      </div>
    </div>
  );
}
