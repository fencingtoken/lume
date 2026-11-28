import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Columns2, Diff, Grid2x2, Layers, SplitSquareHorizontal } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Segmented } from "@/ui/Segmented";
import "./styles/image-diff.css";

type ImageDiffMode = "side" | "swipe" | "onion" | "pixel";

export interface ImageDiffSurfaceProps {
  originalSrc?: string | null;
  modifiedSrc?: string | null;
  alt: string;
}

interface Dimensions {
  w: number;
  h: number;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;

export function isImageDiffPath(path: string): boolean {
  return IMAGE_EXT.test(path);
}

function formatDims(d: Dimensions | null): string {
  return d ? d.w + " × " + d.h : "";
}

export function ImageDiffSurface({ originalSrc, modifiedSrc, alt }: ImageDiffSurfaceProps) {
  const t = useT();
  const bothSides = Boolean(originalSrc && modifiedSrc);
  const [mode, setMode] = useState<ImageDiffMode>("side");
  const [checker, setChecker] = useState(true);
  const [swipePos, setSwipePos] = useState(0.5);
  const [onionAlpha, setOnionAlpha] = useState(0.5);
  const [origDims, setOrigDims] = useState<Dimensions | null>(null);
  const [modDims, setModDims] = useState<Dimensions | null>(null);
  const [pixelStats, setPixelStats] = useState<{ changed: number; total: number } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const swipeBoxRef = useRef<HTMLDivElement | null>(null);

  const effectiveMode: ImageDiffMode = bothSides ? mode : "side";

  useEffect(() => {
    setOrigDims(null);
    setModDims(null);
    setPixelStats(null);
  }, [originalSrc, modifiedSrc]);

  useEffect(() => {
    if (effectiveMode !== "pixel" || !originalSrc || !modifiedSrc) return;
    let cancelled = false;
    const imgA = new Image();
    const imgB = new Image();
    imgA.crossOrigin = "anonymous";
    imgB.crossOrigin = "anonymous";

    const loadImg = (img: HTMLImageElement, src: string) =>
      new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("decode failed"));
        img.src = src;
      });

    void Promise.all([loadImg(imgA, originalSrc), loadImg(imgB, modifiedSrc)])
      .then(() => {
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const w = Math.min(2048, Math.max(1, imgA.naturalWidth || 256, imgB.naturalWidth || 256));
        const h = Math.min(2048, Math.max(1, imgA.naturalHeight || 256, imgB.naturalHeight || 256));
        canvas.width = w;
        canvas.height = h;

        const offA = document.createElement("canvas");
        offA.width = w;
        offA.height = h;
        const ctxA = offA.getContext("2d");
        const offB = document.createElement("canvas");
        offB.width = w;
        offB.height = h;
        const ctxB = offB.getContext("2d");
        const outCtx = canvas.getContext("2d");
        if (!ctxA || !ctxB || !outCtx) return;

        ctxA.drawImage(imgA, 0, 0, w, h);
        ctxB.drawImage(imgB, 0, 0, w, h);
        const dataA = ctxA.getImageData(0, 0, w, h).data;
        const dataB = ctxB.getImageData(0, 0, w, h).data;
        const out = outCtx.createImageData(w, h);
        const dst = out.data;

        let changed = 0;
        const total = w * h;
        for (let i = 0; i < dst.length; i += 4) {
          const dr = Math.abs(dataA[i]! - dataB[i]!);
          const dg = Math.abs(dataA[i + 1]! - dataB[i + 1]!);
          const db = Math.abs(dataA[i + 2]! - dataB[i + 2]!);
          const da = Math.abs(dataA[i + 3]! - dataB[i + 3]!);
          if (dr + dg + db + da > 12) {
            changed += 1;
            dst[i] = 232;
            dst[i + 1] = 68;
            dst[i + 2] = 90;
            dst[i + 3] = 235;
          } else {
            const lum = Math.round(dataB[i]! * 0.299 + dataB[i + 1]! * 0.587 + dataB[i + 2]! * 0.114);
            dst[i] = lum;
            dst[i + 1] = lum;
            dst[i + 2] = lum;
            dst[i + 3] = Math.round(dataB[i + 3]! * 0.28);
          }
        }
        outCtx.putImageData(out, 0, 0);
        setPixelStats({ changed, total });
      })
      .catch(() => {
        if (!cancelled) setPixelStats(null);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveMode, originalSrc, modifiedSrc]);

  const updateSwipeFromPointer = (clientX: number) => {
    const box = swipeBoxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    if (rect.width <= 0) return;
    setSwipePos(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)));
  };

  return (
    <div className="img-diff" data-image-diff={effectiveMode}>
      <div className="img-diff__bar">
        {bothSides ? (
          <Segmented<ImageDiffMode>
            size="sm"
            value={effectiveMode}
            onChange={setMode}
            options={[
              { value: "side", label: t("git.imageDiff.sideBySide"), icon: Columns2 },
              { value: "swipe", label: t("git.imageDiff.swipe"), icon: SplitSquareHorizontal },
              { value: "onion", label: t("git.imageDiff.onion"), icon: Layers },
              { value: "pixel", label: t("git.imageDiff.pixel"), icon: Diff },
            ]}
          />
        ) : null}
        {effectiveMode === "onion" ? (
          <label className="img-diff__slider-group">
            <span>{t("git.imageDiff.opacity")}</span>
            <input
              type="range"
              className="img-diff__slider"
              min={0}
              max={1}
              step={0.02}
              value={onionAlpha}
              onChange={(e) => setOnionAlpha(Number(e.currentTarget.value))}
            />
          </label>
        ) : null}
        {effectiveMode === "pixel" && pixelStats ? (
          <span className="img-diff__meta">
            {pixelStats.changed === 0
              ? t("git.imageDiff.identical")
              : t("git.imageDiff.changedPixels", {
                  pct: ((pixelStats.changed / Math.max(1, pixelStats.total)) * 100).toFixed(2),
                  n: pixelStats.changed.toLocaleString(),
                })}
          </span>
        ) : null}
        <span className="img-diff__spacer" />
        <IconButton
          icon={Grid2x2}
          size="sm"
          label={t("code.image.background")}
          tip={t("code.image.background")}
          active={checker}
          onClick={() => setChecker((v) => !v)}
        />
      </div>

      <div className={clsx("img-diff__stage", checker && "is-checker")}>
        {effectiveMode === "side" ? (
          <div className="img-diff__pair">
            {originalSrc ? (
              <div className="img-diff__card" data-side="before">
                <div className="img-diff__card-head">
                  <span>{t("git.imageDiff.before")}</span>
                  <span className="img-diff__card-dims">{formatDims(origDims)}</span>
                </div>
                <div className="img-diff__frame">
                  <img
                    src={originalSrc}
                    alt={alt + " (" + t("git.imageDiff.before") + ")"}
                    onLoad={(e) =>
                      setOrigDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
                    }
                  />
                </div>
              </div>
            ) : null}
            {modifiedSrc ? (
              <div className="img-diff__card" data-side="after">
                <div className="img-diff__card-head">
                  <span>{t("git.imageDiff.after")}</span>
                  <span className="img-diff__card-dims">{formatDims(modDims)}</span>
                </div>
                <div className="img-diff__frame">
                  <img
                    src={modifiedSrc}
                    alt={alt + " (" + t("git.imageDiff.after") + ")"}
                    onLoad={(e) =>
                      setModDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
                    }
                  />
                </div>
              </div>
            ) : null}
          </div>
        ) : effectiveMode === "swipe" && originalSrc && modifiedSrc ? (
          <div
            ref={swipeBoxRef}
            className="img-diff__swipe img-diff__frame"
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              updateSwipeFromPointer(event.clientX);
            }}
            onPointerMove={(event) => {
              if (event.buttons === 1) updateSwipeFromPointer(event.clientX);
            }}
          >
            <img className="img-diff__swipe-base" src={modifiedSrc} alt={alt} draggable={false} />
            <img
              className="img-diff__swipe-over"
              src={originalSrc}
              alt={alt}
              draggable={false}
              style={{ clipPath: `inset(0 ${(1 - swipePos) * 100}% 0 0)` }}
            />
            <span className="img-diff__swipe-line" style={{ left: swipePos * 100 + "%" }} />
          </div>
        ) : effectiveMode === "onion" && originalSrc && modifiedSrc ? (
          <div className="img-diff__onion img-diff__frame">
            <img src={originalSrc} alt={alt} draggable={false} />
            <img src={modifiedSrc} alt={alt} draggable={false} style={{ opacity: onionAlpha }} />
          </div>
        ) : (
          <div className="img-diff__frame">
            <canvas ref={canvasRef} aria-label={t("git.imageDiff.pixel")} />
          </div>
        )}
      </div>
    </div>
  );
}
