import { useCallback, useEffect, useRef, useState } from "react";
import { FileWarning } from "lucide-react";
import clsx from "clsx";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { LineIcon } from "@/ui/icon";
import type { PdfHitRect } from "./usePdfFind";

interface PageSize {
  width: number;
  height: number;
}

interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  /** Scroll container used as the IntersectionObserver root. */
  root: HTMLElement | null;
  /** Accessible page label, e.g. "Page 2 of 12". */
  label: string;
  errorLabel: string;
  /** Fallback box size (CSS px) until the page itself reports its viewport. */
  estimateWidth: number;
  estimateHeight: number;
  /** Measure the page box even while off screen (cheap for ordinary PDFs). */
  eagerMeasure: boolean;
  highlights?: PdfHitRect[];
  registerNode: (page: number, node: HTMLDivElement | null) => void;
}

const MAX_DPR = 2;
const MIN_DPR = 0.4;
/** Backing-store budget per page (~32 MB) so deep zoom cannot exhaust memory. */
const MAX_CANVAS_PIXELS = 8_000_000;
/** Render pages slightly before they scroll into view. */
const PRELOAD_MARGIN = "900px 0px 900px 0px";
/** Beyond this distance a painted canvas is released to free memory. */
const RELEASE_MARGIN = "2600px 0px 2600px 0px";

/**
 * One PDF page. Only fetches and paints its canvas once it nears the viewport,
 * which keeps long documents cheap to scroll. The wrapper reserves the exact
 * page size up front, so scrolling never jumps while canvases arrive.
 */
export function PdfPage({
  doc,
  pageNumber,
  scale,
  root,
  label,
  errorLabel,
  estimateWidth,
  estimateHeight,
  eagerMeasure,
  highlights,
  registerNode,
}: PdfPageProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderedScale = useRef<number | null>(null);
  const renderTask = useRef<RenderTask | null>(null);

  const [size, setSize] = useState<PageSize | null>(null);
  const [visible, setVisible] = useState(false);
  const [near, setNear] = useState(true);
  const [paintedScale, setPaintedScale] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  const setWrapper = useCallback(
    (node: HTMLDivElement | null) => {
      wrapperRef.current = node;
      registerNode(pageNumber, node);
    },
    [pageNumber, registerNode],
  );

  // Reserve the page box as soon as the document is ready (even off screen).
  useEffect(() => {
    if (!eagerMeasure && !visible) return;
    let cancelled = false;
    doc
      .getPage(pageNumber)
      .then((page: PDFPageProxy) => {
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        setSize((previous) => {
          if (
            previous &&
            Math.abs(previous.width - viewport.width) < 0.5 &&
            Math.abs(previous.height - viewport.height) < 0.5
          ) {
            return previous;
          }
          return { width: viewport.width, height: viewport.height };
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [doc, pageNumber, scale, eagerMeasure, visible]);

  // Render lazily, around one viewport ahead of the scroll position.
  useEffect(() => {
    const node = wrapperRef.current;
    if (!node || !root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setVisible(entry.isIntersecting);
      },
      { root, rootMargin: PRELOAD_MARGIN, threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [root, pageNumber]);

  // Drop the bitmap once a page is far off screen; scrolling back re-renders it.
  useEffect(() => {
    const node = wrapperRef.current;
    if (!node || !root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setNear(entry.isIntersecting);
      },
      { root, rootMargin: RELEASE_MARGIN, threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [root, pageNumber]);

  useEffect(() => {
    if (near) return;
    const canvas = canvasRef.current;
    if (canvas && (canvas.width > 0 || canvas.height > 0)) {
      canvas.width = 0;
      canvas.height = 0;
    }
    renderedScale.current = null;
    setPaintedScale(null);
  }, [near]);

  useEffect(() => {
    if (!visible || !size) return;
    if (renderedScale.current === scale) return;

    let cancelled = false;
    const run = async () => {
      try {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const viewport = page.getViewport({ scale });
        const cssPixels = Math.max(1, viewport.width * viewport.height);
        const budgetDpr = Math.sqrt(MAX_CANVAS_PIXELS / cssPixels);
        const dpr = Math.max(
          MIN_DPR,
          Math.min(MAX_DPR, window.devicePixelRatio || 1, budgetDpr),
        );
        const width = Math.max(1, Math.floor(viewport.width * dpr));
        const height = Math.max(1, Math.floor(viewport.height * dpr));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;

        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("2D canvas unavailable");
        context.save();
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.restore();

        const task = page.render({
          canvasContext: context,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        renderTask.current = task;
        await task.promise;
        if (cancelled) return;

        renderedScale.current = scale;
        setFailed(false);
        setPaintedScale(scale);
        page.cleanup();
      } catch (error) {
        if (cancelled) return;
        const name = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
        if (name === "RenderingCancelledException") return;
        setFailed(true);
      }
    };
    void run();

    return () => {
      cancelled = true;
      renderTask.current?.cancel();
      renderTask.current = null;
    };
  }, [doc, pageNumber, scale, visible, size]);

  const ready = paintedScale === scale && !failed;

  return (
    <div
      ref={setWrapper}
      className={clsx("pdf-page", failed && "is-failed")}
      data-page={pageNumber}
      style={{ width: (size?.width ?? estimateWidth) + "px", height: (size?.height ?? estimateHeight) + "px" }}
    >
      <canvas
        ref={canvasRef}
        className={clsx("pdf-page__canvas", ready && "is-ready")}
        style={size ? { width: size.width + "px", height: size.height + "px" } : undefined}
        role="img"
        aria-label={label}
      />
      {highlights && highlights.length > 0 ? (
        <div className="pdf-page__highlights" aria-hidden="true">
          {highlights.map((rect, idx) => (
            <span
              key={idx}
              className={clsx("pdf-page__hit", rect.active && "is-active")}
              style={{
                left: rect.left * 100 + "%",
                top: rect.top * 100 + "%",
                width: rect.width * 100 + "%",
                height: rect.height * 100 + "%",
              }}
            />
          ))}
        </div>
      ) : null}
      {!ready ? (
        <div className="pdf-page__placeholder" aria-hidden="true">
          <span className="pdf-page__shimmer" />
          <span className="pdf-page__number">{pageNumber}</span>
        </div>
      ) : null}
      {failed ? (
        <div className="pdf-page__failed" role="img" aria-label={errorLabel}>
          <LineIcon icon={FileWarning} size={20} />
        </div>
      ) : null}
    </div>
  );
}
