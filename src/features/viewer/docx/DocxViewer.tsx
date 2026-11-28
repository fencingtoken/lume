import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ExternalLink, FileWarning, RefreshCw } from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { openExternal, openPath } from "@/lib/ipc";
import { formatBytes } from "@/lib/format";
import { isZoomKey } from "@/lib/uiZoom";
import { Button } from "@/ui/Button";
import { Spinner } from "@/ui/Spinner";
import { useBinaryFile } from "../shared/useBinaryFile";
import { DocxToolbar } from "./DocxToolbar";
import { FloatingFindCard } from "@/ui/FloatingFindCard";
import { useDomFind } from "../shared/useDomFind";
import { useViewerFindTrigger } from "../shared/useViewerFindTrigger";
import { classifyDocxHref } from "./docxSafety";
import { useDocxRender } from "./useDocxRender";
import "../shared/office.css";
import "./docx.css";
import { LineIcon } from "@/ui/icon";

type ZoomMode = "fit" | "custom";

const MIN_SCALE = 0.4;
const MAX_SCALE = 3;
const MAX_FIT_SCALE = 2;
/** Horizontal breathing room around the rendered page when fitting to width. */
const FIT_PADDING = 48;
const ZOOM_STEP = 1.25;

interface DocSize {
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function DocxViewer({ tab }: ViewerProps) {
  const t = useT();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const file = useBinaryFile(path);
  const bytes = file.status === "ready" ? file.bytes : null;

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  const render = useDocxRender(bytes, bodyRef, styleRef);

  const [stageWidth, setStageWidth] = useState(0);
  const [docSize, setDocSize] = useState<DocSize>({ width: 0, height: 0 });
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit");
  const [customScale, setCustomScale] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);

  const ready = render.kind === "ready";
  const domFind = useDomFind({
    contentRef: bodyRef,
    scrollerRef: stageRef,
    revision: ready ? render.pages : 0,
    enabled: ready,
  });
  useViewerFindTrigger(rootRef, domFind.openFind, ready);
  const totalPages = ready ? render.pages : 0;
  const fileSize = file.status === "ready" ? file.size : null;

  const fitScale =
    docSize.width > 0 && stageWidth > 0
      ? clamp((stageWidth - FIT_PADDING * 2) / docSize.width, MIN_SCALE, MAX_FIT_SCALE)
      : 1;
  const scale = zoomMode === "fit" ? fitScale : customScale;
  // Latest scale for observers that measure transformed boxes.
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  // Track the stage width before paint so "fit width" is right on first frame.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      setStageWidth((previous) => (previous === stage.clientWidth ? previous : stage.clientWidth));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(stage);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // Measure the rendered document once at its natural size. Zoom is applied with
  // a transform, so the content never re-flows while stepping through zoom levels.
  useLayoutEffect(() => {
    const content = bodyRef.current;
    if (!content) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const rect = content.getBoundingClientRect();
      const zoom = scaleRef.current || 1;
      const width = rect.width / zoom;
      const height = rect.height / zoom;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
      setDocSize((previous) =>
        Math.abs(previous.width - width) < 0.5 && Math.abs(previous.height - height) < 0.5
          ? previous
          : { width, height },
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(content);
    schedule();
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // A freshly rendered document starts at the top, fitted to the stage.
  useEffect(() => {
    if (render.kind !== "ready") return;
    setCurrentPage(1);
    setZoomMode("fit");
    stageRef.current?.scrollTo({ top: 0 });
  }, [render.kind, render.kind === "ready" ? render.pages : 0]);

  // Document links must never navigate the app window: web and mail links open
  // in the default app, bookmarks scroll within the document, the rest is inert.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const onLinkClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link || !body.contains(link)) return;
      event.preventDefault();
      if (event.type !== "click") return;
      const target = classifyDocxHref(link.getAttribute("href"));
      if (target.kind === "external") {
        void openExternal(target.url).catch(() => undefined);
      } else if (target.kind === "anchor") {
        const anchor = body.querySelector('[id="' + CSS.escape(target.id) + '"]');
        const stage = stageRef.current;
        if (!anchor || !stage) return;
        const offset = anchor.getBoundingClientRect().top - stage.getBoundingClientRect().top;
        stage.scrollTo({ top: Math.max(0, stage.scrollTop + offset - 8) });
      }
    };
    body.addEventListener("click", onLinkClick);
    // Middle clicks would ask the web view for a new window.
    body.addEventListener("auxclick", onLinkClick);
    return () => {
      body.removeEventListener("click", onLinkClick);
      body.removeEventListener("auxclick", onLinkClick);
    };
  }, []);

  const sections = useCallback((): HTMLElement[] => {
    const host = bodyRef.current;
    if (!host) return [];
    return Array.from(host.querySelectorAll<HTMLElement>("section.docx"));
  }, []);

  // Keep the page in view when the zoom factor changes or the window resizes.
  const anchoredScale = useRef(scale);
  useLayoutEffect(() => {
    if (anchoredScale.current === scale) return;
    anchoredScale.current = scale;
    if (currentPage <= 1) return;
    const stage = stageRef.current;
    const list = sections();
    if (!stage || list.length === 0) return;
    const target = list[Math.min(currentPage, list.length) - 1];
    if (!target) return;
    const stageRect = stage.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    stage.scrollTop += rect.top - stageRect.top - 8;
  }, [scale, currentPage, sections]);

  // Page indicator follows the scroll position; one state write per frame at most.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !ready) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const list = sections();
      if (list.length === 0) return;
      const stageRect = stage.getBoundingClientRect();
      const probe = stageRect.top + Math.min(stageRect.height * 0.4, 280);
      let page = 1;
      list.forEach((section, index) => {
        if (section.getBoundingClientRect().top <= probe) page = index + 1;
      });
      setCurrentPage((previous) => (previous === page ? previous : page));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    stage.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      stage.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ready, sections]);

  const zoomIn = useCallback(() => {
    setZoomMode("custom");
    setCustomScale(clamp(scaleRef.current * ZOOM_STEP, MIN_SCALE, MAX_SCALE));
  }, []);

  const zoomOut = useCallback(() => {
    setZoomMode("custom");
    setCustomScale(clamp(scaleRef.current / ZOOM_STEP, MIN_SCALE, MAX_SCALE));
  }, []);

  const fitWidth = useCallback(() => setZoomMode("fit"), []);
  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);
  const retry = useCallback(() => file.reload(), [file]);

  function onStageKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.altKey) return;
    // ⌘= / ⌘- / ⌘0 zoom the page while it has focus, not the interface.
    if ((event.metaKey || event.ctrlKey) && !isZoomKey(event.key)) return;
    const target = event.target as HTMLElement;
    if (target !== event.currentTarget && target.closest("input, textarea, button, a, [contenteditable='true']")) return;
    if (!ready) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomIn();
    } else if (event.key === "-") {
      event.preventDefault();
      zoomOut();
    } else if (event.key === "0") {
      event.preventDefault();
      fitWidth();
    }
  }

  const fileError = file.status === "error" ? file.error : null;
  const renderError = render.kind === "error" ? render.message : null;
  const errorMessage = fileError ?? renderError;
  const busyLabel =
    render.kind === "layout"
      ? t("office.docx.rendering")
      : file.status === "loading" || render.kind === "idle" || render.kind === "parsing"
        ? t("office.docx.loading")
        : null;

  const meta =
    ready && fileSize !== null
      ? t("office.docx.notice") + " · " + formatBytes(fileSize)
      : t("office.docx.notice");

  const scalerWidth = docSize.width > 0 ? docSize.width * scale : undefined;
  const scalerHeight = docSize.height > 0 ? docSize.height * scale : undefined;

  return (
    <div ref={rootRef} className="office-root docx-root" style={{ position: "relative" }}>
      <DocxToolbar
        title={tab.title}
        meta={meta}
        currentPage={currentPage}
        totalPages={totalPages}
        scale={scale}
        zoomMode={zoomMode}
        ready={ready}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        findOpen={domFind.open}
        onFind={domFind.openFind}
        onFitWidth={fitWidth}
        onOpenExternal={openDefaultApp}
      />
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

      <div
        ref={stageRef}
        className={ready ? "office-stage docx-stage is-ready" : "office-stage docx-stage is-busy"}
        tabIndex={0}
        role="region"
        aria-label={t("office.docx.title")}
        aria-busy={!ready || undefined}
        onKeyDown={onStageKeyDown}
      >
        <div className="docx-pages">
          <div
            className="docx-scaler"
            style={{ width: scalerWidth, height: scalerHeight }}
          >
            <div
              ref={bodyRef}
              className="docx-content"
              style={{ transform: "scale(" + scale + ")" }}
              aria-hidden={!ready}
            />
            <div ref={styleRef} className="docx-styles" aria-hidden="true" />
          </div>
        </div>

        {!ready ? (
          <div className="docx-state">
            {errorMessage ? (
              <div className="office-state" role="alert">
                <div className="office-state__icon" aria-hidden="true">
                  <LineIcon icon={FileWarning} size={20} />
                </div>
                <div className="office-state__title">{t("office.docx.error")}</div>
                <div className="office-state__detail">{errorMessage}</div>
                <div className="office-state__actions">
                  <Button size="sm" variant="soft" onClick={retry}>
                    <LineIcon icon={RefreshCw} size={14} />
                    {t("common.retry")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={openDefaultApp}>
                    <LineIcon icon={ExternalLink} size={14} />
                    {t("office.docx.openExternal")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="office-state" role="status">
                <Spinner size={16} />
                <div className="office-state__detail">{busyLabel ?? t("office.docx.loading")}</div>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
