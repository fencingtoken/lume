import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileWarning,
  Maximize2,
  Minus,
  Plus,
  Presentation,
  RefreshCw,
} from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { openPath } from "@/lib/ipc";
import { isZoomKey } from "@/lib/uiZoom";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { prepareDeck } from "./prepareDeck";
import { useBinaryFile } from "../shared/useBinaryFile";
import { wholeArrayBuffer } from "../shared/utils";
import "../shared/office.css";
import "./pptx.css";
import { LineIcon } from "@/ui/icon";

/** Fixed virtual canvas. The deck is rendered once at this size, then scaled with CSS. */
const SLIDE_W = 1280;
const SLIDE_H = 720;
const STAGE_PADDING_X = 72;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 3;
const ZOOM_STEP = 1.25;

type PptxPreviewer = ReturnType<(typeof import("pptx-preview"))["init"]>;
type RenderState = "idle" | "rendering" | "ready" | "error";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function humanizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  if (!trimmed) return "";
  return trimmed.length > 320 ? trimmed.slice(0, 317) + "…" : trimmed;
}

export function PptxViewer({ tab }: ViewerProps) {
  const t = useT();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const file = useBinaryFile(path);
  const bytes = file.status === "ready" ? file.bytes : null;

  const [renderState, setRenderState] = useState<RenderState>("idle");
  const [renderError, setRenderError] = useState<string | null>(null);
  const [slideCount, setSlideCount] = useState(0);
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [retryToken, setRetryToken] = useState(0);

  const previewerRef = useRef<PptxPreviewer | null>(null);
  const indexRef = useRef(0);
  const canvasRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  // Track the available width for "fit width". ResizeObserver fires per frame while the
  // window or sidebar is dragged, so throttle the React update instead of rendering each frame.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    setViewportWidth(stage.clientWidth);
    let timer: number | null = null;
    const flush = () => {
      timer = null;
      setViewportWidth(stage.clientWidth);
    };
    const observer = new ResizeObserver(() => {
      if (timer !== null) return;
      timer = window.setTimeout(flush, 100);
    });
    observer.observe(stage);
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const resetToFirstSlide = useCallback(() => {
    indexRef.current = 0;
    setIndex(0);
  }, []);

  // Load the deck into pptx-preview. The library is large (it pulls ECharts), so import lazily.
  useEffect(() => {
    const container = canvasRef.current;
    const clearCanvas = () => {
      const current = previewerRef.current;
      previewerRef.current = null;
      try {
        current?.destroy();
      } catch {
        /* the previewer may already be disposed */
      }
      if (container) container.innerHTML = "";
    };

    if (!bytes || !container) {
      clearCanvas();
      setRenderState("idle");
      setRenderError(null);
      setSlideCount(0);
      resetToFirstSlide();
      return;
    }

    let cancelled = false;
    clearCanvas();
    setRenderState("rendering");
    setRenderError(null);
    setSlideCount(0);
    resetToFirstSlide();
    setZoom(1);

    // pptx-preview and JSZip only read the buffer; it stays shared with the file state.
    const buffer = wholeArrayBuffer(bytes);

    void (async () => {
      try {
        const prepared = await prepareDeck(buffer);
        if (cancelled) return;
        const { init } = await import("pptx-preview");
        if (cancelled) return;

        const previewer = init(container, { width: SLIDE_W, height: SLIDE_H, mode: "slide" });
        previewerRef.current = previewer;
        await previewer.preview(prepared);
        if (cancelled) return;

        // The library renders one slide at a time in "slide" mode, so a 500-slide deck
        // only ever holds one slide's DOM. slideCount is available right after preview.
        const count = previewer.slideCount;
        setSlideCount(Number.isFinite(count) && count > 0 ? count : 0);
        setRenderState("ready");
      } catch (error) {
        if (cancelled) return;
        clearCanvas();
        setRenderError(humanizeError(error));
        setRenderState("error");
      }
    })();

    return () => {
      cancelled = true;
      clearCanvas();
    };
  }, [bytes, retryToken, resetToFirstSlide]);

  // Cmd/Ctrl + wheel zooms without stealing the normal scroll gesture. Wheel events are
  // accumulated and flushed at most every 80ms so a trackpad gesture does not re-render per frame.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let timer: number | null = null;
    let factor = 1;
    const flush = () => {
      timer = null;
      const pending = factor;
      factor = 1;
      if (pending !== 1) setZoom((value) => clamp(value * pending, MIN_ZOOM, MAX_ZOOM));
    };
    const onWheel = (event: WheelEvent) => {
      if (!(event.metaKey || event.ctrlKey) || renderState !== "ready") return;
      event.preventDefault();
      factor *= Math.exp(-event.deltaY * 0.0016);
      if (timer === null) timer = window.setTimeout(flush, 80);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [renderState]);

  const fitScale = viewportWidth > 0 ? clamp((viewportWidth - STAGE_PADDING_X) / SLIDE_W, 0.12, 2.4) : 1;
  const scale = fitScale * zoom;
  const scaledHeight = Math.max(1, SLIDE_H * scale);
  const percentage = Math.round(scale * 100);
  const ready = renderState === "ready";
  const fileError = file.status === "error" ? file.error : null;
  const errorText = fileError ?? (renderState === "error" ? renderError : null);

  const goTo = useCallback(
    (next: number) => {
      const previewer = previewerRef.current;
      if (!previewer || slideCount <= 0) return;
      const target = clamp(next, 0, slideCount - 1);
      if (target === indexRef.current) return;
      try {
        previewer.renderSingleSlide(target);
      } catch {
        return;
      }
      indexRef.current = target;
      setIndex(target);
    },
    [slideCount],
  );

  const openExternal = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);

  const fileFailed = file.status === "error";
  const reloadFile = file.reload;
  const retry = useCallback(() => {
    setRenderError(null);
    setZoom(1);
    // A failed read has no bytes to render again: read the file once more.
    if (fileFailed) reloadFile();
    else setRetryToken((value) => value + 1);
  }, [fileFailed, reloadFile]);

  const onStageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!ready || event.altKey) return;
    // ⌘= / ⌘- / ⌘0 zoom the slide while it has focus (not the interface);
    // other ⌘ combinations stay with the app shortcuts.
    if ((event.metaKey || event.ctrlKey) && !isZoomKey(event.key)) return;
    if (event.key === "ArrowLeft" || event.key === "PageUp") {
      event.preventDefault();
      goTo(indexRef.current - 1);
    } else if (event.key === "ArrowRight" || event.key === "PageDown") {
      event.preventDefault();
      goTo(indexRef.current + 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      goTo(0);
    } else if (event.key === "End") {
      event.preventDefault();
      goTo(slideCount - 1);
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      setZoom((value) => clamp(value * ZOOM_STEP, MIN_ZOOM, MAX_ZOOM));
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      setZoom((value) => clamp(value / ZOOM_STEP, MIN_ZOOM, MAX_ZOOM));
    } else if (event.key === "0") {
      event.preventDefault();
      setZoom(1);
    }
  };

  const loadingLabel = file.status === "loading" ? t("office.pptx.loading") : t("office.pptx.rendering");
  const showLoading = !errorText && (file.status === "loading" || !ready);
  const openAction = (
    <Button size="sm" variant="ghost" onClick={openExternal}>
      <LineIcon icon={ExternalLink} size={14} />
      {t("office.pptx.openExternal")}
    </Button>
  );

  return (
    <div className="office-root pptx-root">
      <div className="office-toolbar">
        <div className="office-toolbar__title">
          <LineIcon icon={Presentation} size={14} className="office-toolbar__icon" aria-hidden="true" />
          <span className="office-toolbar__name" title={tab.title}>
            {tab.title}
          </span>
          {ready && slideCount > 0 ? (
            <span className="office-toolbar__meta">{t("office.pptx.slides", { n: slideCount })}</span>
          ) : null}
        </div>

        {ready && slideCount > 0 ? (
          <div className="pptx-nav">
            <IconButton
              icon={ChevronLeft}
              size="sm"
              label={t("office.pptx.prev")}
              tip={t("office.pptx.prev")}
              disabled={index <= 0}
              onClick={() => goTo(indexRef.current - 1)}
            />
            <span className="pptx-counter" aria-live="polite">
              {t("office.pptx.slide", { n: index + 1, total: slideCount })}
            </span>
            <IconButton
              icon={ChevronRight}
              size="sm"
              label={t("office.pptx.next")}
              tip={t("office.pptx.next")}
              disabled={index >= slideCount - 1}
              onClick={() => goTo(indexRef.current + 1)}
            />
          </div>
        ) : null}

        <div className="office-toolbar__spacer" />

        <IconButton
          icon={Minus}
          size="sm"
          label={t("office.pptx.zoomOut")}
          tip={t("office.pptx.zoomOut")}
          disabled={!ready || zoom <= MIN_ZOOM + 0.001}
          onClick={() => setZoom((value) => clamp(value / ZOOM_STEP, MIN_ZOOM, MAX_ZOOM))}
        />
        <span className="pptx-zoom" aria-live="polite">
          {percentage}%
        </span>
        <IconButton
          icon={Plus}
          size="sm"
          label={t("office.pptx.zoomIn")}
          tip={t("office.pptx.zoomIn")}
          disabled={!ready || zoom >= MAX_ZOOM - 0.001}
          onClick={() => setZoom((value) => clamp(value * ZOOM_STEP, MIN_ZOOM, MAX_ZOOM))}
        />
        <IconButton
          icon={Maximize2}
          size="sm"
          label={t("office.pptx.fitWidth")}
          tip={t("office.pptx.fitWidth")}
          active={Math.abs(zoom - 1) < 0.001}
          disabled={!ready}
          onClick={() => setZoom(1)}
        />
        <span className="office-toolbar__separator" aria-hidden="true" />
        <IconButton
          icon={ExternalLink}
          size="sm"
          label={t("office.pptx.openExternal")}
          tip={t("office.pptx.openExternal")}
          onClick={openExternal}
        />
      </div>

      <div className="pptx-body">
        <div
          ref={stageRef}
          className="office-stage pptx-stage"
          tabIndex={0}
          onKeyDown={onStageKeyDown}
          aria-label={t("office.pptx.title")}
        >
          <div className="pptx-center">
            <div className="pptx-sizer" style={{ width: SLIDE_W * scale, height: scaledHeight }}>
              <div
                ref={canvasRef}
                className="pptx-canvas"
                style={{
                  width: SLIDE_W,
                  height: SLIDE_H,
                  transform: "scale(" + scale + ")",
                  opacity: ready ? 1 : 0,
                }}
              />
            </div>
          </div>
        </div>

        {showLoading ? (
          <div className="pptx-overlay" role="status">
            <Spinner size={16} />
            <span>{loadingLabel}</span>
          </div>
        ) : null}

        {errorText ? (
          <div className="pptx-overlay pptx-overlay--solid">
            <EmptyState
              icon={FileWarning}
              title={t("office.pptx.error")}
              description={errorText || undefined}
              action={
                <div className="pptx-error-actions">
                  <Button size="sm" variant="soft" onClick={retry}>
                    <LineIcon icon={RefreshCw} size={14} />
                    {t("common.retry")}
                  </Button>
                  {openAction}
                </div>
              }
            />
          </div>
        ) : null}

        {ready && slideCount === 0 ? (
          <div className="pptx-overlay pptx-overlay--solid">
            <EmptyState icon={Presentation} title={t("office.pptx.error")} action={openAction} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
