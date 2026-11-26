import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import {
  ExternalLink,
  Grid2x2,
  Image as ImageIcon,
  ImageOff,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Scan,
} from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { fileUrl, openPath } from "@/lib/ipc";
import { isZoomKey } from "@/lib/uiZoom";
import { Button } from "@/ui/Button";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import "./image.css";
import { LineIcon } from "@/ui/icon";

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const FIT_PADDING = 48;

type ImageStatus = "loading" | "ready" | "error";
type ZoomMode = "fit" | "actual" | "custom";

interface Size {
  width: number;
  height: number;
}

interface Offset {
  x: number;
  y: number;
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

function clampOffset(value: Offset, scale: number, natural: Size | null, viewport: Size): Offset {
  if (!natural) return { x: 0, y: 0 };
  const maxX = Math.max(0, (natural.width * scale - viewport.width) / 2);
  const maxY = Math.max(0, (natural.height * scale - viewport.height) / 2);
  return {
    x: Math.min(maxX, Math.max(-maxX, value.x)),
    y: Math.min(maxY, Math.max(-maxY, value.y)),
  };
}

export function ImageViewer({ tab }: ViewerProps) {
  const t = useT();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const src = path ? fileUrl(path) : "";

  const [status, setStatus] = useState<ImageStatus>("loading");
  const [natural, setNatural] = useState<Size | null>(null);
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState<Offset>({ x: 0, y: 0 });
  const [mode, setMode] = useState<ZoomMode>("fit");
  const [checker, setChecker] = useState(false);
  const [retry, setRetry] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const draggingRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const [grabbing, setGrabbing] = useState(false);

  const naturalRef = useRef<Size | null>(null);
  naturalRef.current = natural;
  const viewportRef = useRef<Size>(viewport);
  viewportRef.current = viewport;
  const offsetRef = useRef<Offset>(offset);
  offsetRef.current = offset;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const modeRef = useRef<ZoomMode>(mode);
  modeRef.current = mode;

  // Reset everything when a different file is opened.
  useEffect(() => {
    setNatural(null);
    setMode("fit");
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setRetry(0);
    setGrabbing(false);
    draggingRef.current = null;
    // WebKit fires load for a memory-cached image before this effect runs, so
    // the reset would leave a decoded image behind the spinner. Read the
    // element instead of waiting for an event that already happened.
    const image = imageRef.current;
    if (path && image?.complete && image.naturalWidth > 0) {
      setNatural({ width: image.naturalWidth, height: image.naturalHeight });
      setStatus("ready");
    } else {
      setStatus(path ? "loading" : "error");
    }
  }, [path]);

  // Track the available stage size so "fit" stays responsive.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => setViewport({ width: stage.clientWidth, height: stage.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const fitScale =
    natural && viewport.width > 0 && viewport.height > 0
      ? clampScale(
          Math.min(
            (viewport.width - FIT_PADDING * 2) / natural.width,
            (viewport.height - FIT_PADDING * 2) / natural.height,
            1,
          ),
        )
      : 1;
  const fitScaleRef = useRef(fitScale);
  fitScaleRef.current = fitScale;

  const effectiveScale = mode === "fit" ? fitScale : scale;
  const effectiveScaleRef = useRef(effectiveScale);
  effectiveScaleRef.current = effectiveScale;

  const zoomAt = useCallback((nextScale: number, anchorX = 0, anchorY = 0) => {
    const oldScale = modeRef.current === "fit" ? fitScaleRef.current : effectiveScaleRef.current;
    const clamped = clampScale(nextScale);
    if (Math.abs(clamped - oldScale) < 0.0001) return;
    const ratio = clamped / oldScale;
    const current = offsetRef.current;
    const moved: Offset = {
      x: anchorX - (anchorX - current.x) * ratio,
      y: anchorY - (anchorY - current.y) * ratio,
    };
    const limited = clampOffset(moved, clamped, naturalRef.current, viewportRef.current);
    scaleRef.current = clamped;
    offsetRef.current = limited;
    modeRef.current = "custom";
    setScale(clamped);
    setOffset(limited);
    setMode("custom");
  }, []);
  const zoomAtRef = useRef(zoomAt);
  zoomAtRef.current = zoomAt;

  // Wheel zoom is anchored at the pointer, so the pixel under the cursor stays put.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (status !== "ready" || !naturalRef.current) return;
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      const anchorX = event.clientX - rect.left - rect.width / 2;
      const anchorY = event.clientY - rect.top - rect.height / 2;
      const current = modeRef.current === "fit" ? fitScaleRef.current : effectiveScaleRef.current;
      const factor = Math.exp(-event.deltaY * 0.0018);
      zoomAtRef.current(current * factor, anchorX, anchorY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [status]);

  const fitToWindow = useCallback(() => {
    setMode("fit");
    setScale(fitScaleRef.current);
    offsetRef.current = { x: 0, y: 0 };
    setOffset({ x: 0, y: 0 });
  }, []);

  const actualSize = useCallback(() => {
    setMode("actual");
    setScale(1);
    offsetRef.current = { x: 0, y: 0 };
    setOffset({ x: 0, y: 0 });
  }, []);

  const canPan =
    status === "ready" &&
    natural != null &&
    (natural.width * effectiveScale > viewport.width + 1 ||
      natural.height * effectiveScale > viewport.height + 1);

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !canPan) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offsetRef.current.x,
      originY: offsetRef.current.y,
    };
    setGrabbing(true);
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const moved: Offset = {
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    };
    const limited = clampOffset(moved, effectiveScaleRef.current, naturalRef.current, viewportRef.current);
    offsetRef.current = limited;
    setOffset(limited);
  }

  function endDrag(event: React.PointerEvent<HTMLDivElement>) {
    const drag = draggingRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    draggingRef.current = null;
    setGrabbing(false);
  }

  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);

  const percentage = Math.round(effectiveScale * 100);
  const dimensions = natural
    ? t("code.image.dimensions", { width: natural.width, height: natural.height })
    : null;

  return (
    <div className="image-root">
      <div className="image-bar">
        <div className="image-bar__title">
          <LineIcon icon={ImageIcon} size={14} className="image-bar__icon" />
          <span className="image-bar__name" title={tab.title}>
            {tab.title}
          </span>
          {dimensions ? <span className="image-bar__meta">{dimensions}</span> : null}
        </div>
        <div className="image-bar__actions">
          <IconButton
            icon={Minus}
            size="sm"
            label={t("code.image.zoomOut")}
            tip={t("code.image.zoomOut")}
            disabled={status !== "ready" || effectiveScale <= MIN_SCALE + 0.0001}
            onClick={() => zoomAt(effectiveScaleRef.current / 1.25, 0, 0)}
          />
          <span className="image-zoom" aria-live="polite">
            {percentage}%
          </span>
          <IconButton
            icon={Plus}
            size="sm"
            label={t("code.image.zoomIn")}
            tip={t("code.image.zoomIn")}
            disabled={status !== "ready" || effectiveScale >= MAX_SCALE - 0.0001}
            onClick={() => zoomAt(effectiveScaleRef.current * 1.25, 0, 0)}
          />
          <span className="image-bar__separator" aria-hidden="true" />
          <IconButton
            icon={Maximize2}
            size="sm"
            label={t("code.image.fit")}
            tip={t("code.image.fit")}
            active={mode === "fit"}
            onClick={fitToWindow}
            disabled={status !== "ready"}
          />
          <IconButton
            icon={Scan}
            size="sm"
            label={t("code.image.actual")}
            tip={t("code.image.actual")}
            active={mode === "actual"}
            onClick={actualSize}
            disabled={status !== "ready"}
          />
          <IconButton
            icon={Grid2x2}
            size="sm"
            label={t("code.image.background")}
            tip={checker ? t("code.image.backgroundSolid") : t("code.image.backgroundChecker")}
            active={checker}
            aria-pressed={checker}
            onClick={() => setChecker((value) => !value)}
          />
        </div>
      </div>

      <div
        ref={stageRef}
        className={clsx(
          "image-stage",
          checker && "is-checker",
          canPan && "is-pannable",
          grabbing && "is-grabbing",
        )}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={(event) => {
          // The focused stage owns the zoom keys even while the image loads,
          // so ⌘= never falls through to the interface zoom by timing.
          if (status !== "ready") {
            if (!event.altKey && isZoomKey(event.key)) event.preventDefault();
            return;
          }
          if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            zoomAt(effectiveScaleRef.current * 1.25, 0, 0);
          } else if (event.key === "-") {
            event.preventDefault();
            zoomAt(effectiveScaleRef.current / 1.25, 0, 0);
          } else if (event.key === "0") {
            event.preventDefault();
            fitToWindow();
          } else if (event.key === "1") {
            event.preventDefault();
            actualSize();
          }
        }}
      >
        <div className="image-canvas">
          {src ? (
            <img
              key={path + ":" + retry}
              ref={imageRef}
              src={src}
              alt={tab.title}
              draggable={false}
              className={clsx("image-canvas__img", status === "ready" && "is-loaded")}
              style={{
                transform: "translate(" + offset.x + "px, " + offset.y + "px) scale(" + effectiveScale + ")",
              }}
              onLoad={(event) => {
                const image = event.currentTarget;
                setNatural({ width: image.naturalWidth, height: image.naturalHeight });
                setStatus("ready");
              }}
              onError={() => {
                setNatural(null);
                setStatus("error");
              }}
            />
          ) : null}

          {status === "loading" ? (
            <div className="image-loading" role="status">
              <Spinner size={16} />
              <span>{t("code.image.loading")}</span>
            </div>
          ) : null}

          {status === "error" ? (
            <div className="image-fallback">
              <EmptyState
                icon={ImageOff}
                title={t("code.image.error")}
                description={t("code.image.errorDesc")}
                action={
                  <div className="image-fallback__actions">
                    <Button
                      size="sm"
                      variant="soft"
                      onClick={() => {
                        setStatus("loading");
                        setRetry((value) => value + 1);
                      }}
                    >
                      <LineIcon icon={RefreshCw} size={14} />
                      {t("code.retry")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={openDefaultApp}>
                      <LineIcon icon={ExternalLink} size={14} />
                      {t("code.openExternal")}
                    </Button>
                  </div>
                }
              />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
