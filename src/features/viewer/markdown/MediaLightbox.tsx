import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, Copy, ExternalLink, Maximize2, Minus, Plus, RotateCcw, X } from "lucide-react";
import { useT } from "@/i18n";
import { copyText } from "@/lib/ipc";
import { useAppStore } from "@/store/appStore";
import { IconButton } from "@/ui/IconButton";
import { sanitizeSvg } from "./sanitize";
import "./lightbox.css";

export type LightboxPayload =
  | { kind: "image"; src: string; alt: string; filePath?: string }
  | { kind: "mermaid"; svg: string; source: string; title: string };

const LIGHTBOX_EVENT = "lume:media-lightbox";

export function openMediaLightbox(payload: LightboxPayload): void {
  window.dispatchEvent(new CustomEvent<LightboxPayload>(LIGHTBOX_EVENT, { detail: payload }));
}

function clampScale(value: number): number {
  return Math.min(8, Math.max(0.2, value));
}

/**
 * Global immersive lightbox for Markdown / Notebook images and Mermaid
 * diagrams: wheel zoom, pointer pan, Fit/Reset, Copy SVG, and Open in Tab.
 */
export function MediaLightboxHost() {
  const t = useT();
  const [item, setItem] = useState<LightboxPayload | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [grabbing, setGrabbing] = useState(false);
  const [copied, setCopied] = useState(false);
  const dragRef = useRef<{ id: number; startX: number; startY: number; ox: number; oy: number; moved: boolean } | null>(
    null,
  );

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<LightboxPayload>).detail;
      if (!detail) return;
      setItem(detail);
      setScale(1);
      setOffset({ x: 0, y: 0 });
      setCopied(false);
    };
    window.addEventListener(LIGHTBOX_EVENT, onOpen);
    return () => window.removeEventListener(LIGHTBOX_EVENT, onOpen);
  }, []);

  const close = useCallback(() => {
    setItem(null);
    setGrabbing(false);
    dragRef.current = null;
  }, []);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        setScale((s) => clampScale(s * 1.25));
      } else if (event.key === "-") {
        event.preventDefault();
        setScale((s) => clampScale(s / 1.25));
      } else if (event.key === "0") {
        event.preventDefault();
        setScale(1);
        setOffset({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [item, close]);

  if (!item) return null;

  const title = item.kind === "image" ? item.alt || item.filePath?.split("/").pop() || t("markdown.imageOpen") : item.title;

  return createPortal(
    <div
      className="md-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-media-lightbox={item.kind}
    >
      <header className="md-lightbox__bar">
        <span className="md-lightbox__title" title={title}>
          {title}
        </span>
        <IconButton
          icon={Minus}
          size="sm"
          label={t("code.image.zoomOut")}
          tip={t("code.image.zoomOut")}
          onClick={() => setScale((s) => clampScale(s / 1.25))}
        />
        <span className="md-lightbox__pct">{Math.round(scale * 100)}%</span>
        <IconButton
          icon={Plus}
          size="sm"
          label={t("code.image.zoomIn")}
          tip={t("code.image.zoomIn")}
          onClick={() => setScale((s) => clampScale(s * 1.25))}
        />
        <IconButton
          icon={ scale === 1 && offset.x === 0 && offset.y === 0 ? Maximize2 : RotateCcw }
          size="sm"
          label={t("markdown.lightbox.reset")}
          tip={t("markdown.lightbox.reset")}
          onClick={() => {
            setScale(1);
            setOffset({ x: 0, y: 0 });
          }}
        />
        {item.kind === "mermaid" ? (
          <IconButton
            icon={copied ? Check : Copy}
            size="sm"
            label={t("markdown.mermaid.copySvg")}
            tip={copied ? t("common.copied") : t("markdown.mermaid.copySvg")}
            onClick={() => {
              void copyText(item.svg).then((ok) => {
                if (ok) {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }
              });
            }}
          />
        ) : item.filePath ? (
          <IconButton
            icon={ExternalLink}
            size="sm"
            label={t("markdown.lightbox.openTab")}
            tip={t("markdown.lightbox.openTab")}
            onClick={() => {
              const target = item.filePath!;
              close();
              useAppStore.getState().openFile(target, { preview: false });
            }}
          />
        ) : null}
        <IconButton
          icon={X}
          size="sm"
          label={t("common.close")}
          tip={t("common.close") + " · Esc"}
          onClick={close}
        />
      </header>
      <div
        className={clsx("md-lightbox__stage", grabbing && "is-grabbing")}
        onWheel={(event) => {
          event.preventDefault();
          const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
          setScale((s) => clampScale(s * factor));
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setGrabbing(true);
          dragRef.current = {
            id: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            ox: offset.x,
            oy: offset.y,
            moved: false,
          };
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.id !== event.pointerId) return;
          const dx = event.clientX - drag.startX;
          const dy = event.clientY - drag.startY;
          if (Math.hypot(dx, dy) > 4) drag.moved = true;
          setOffset({ x: drag.ox + dx, y: drag.oy + dy });
        }}
        onPointerUp={(event) => {
          const drag = dragRef.current;
          dragRef.current = null;
          setGrabbing(false);
          // Clicking the backdrop without dragging dismisses the lightbox.
          if (drag && !drag.moved && event.target === event.currentTarget) {
            close();
          }
        }}
        onDoubleClick={() => {
          setScale((s) => (Math.abs(s - 1) < 0.05 ? 2 : 1));
          setOffset({ x: 0, y: 0 });
        }}
      >
        <div
          className="md-lightbox__canvas"
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
          }}
        >
          {item.kind === "image" ? (
            <img className="md-lightbox__img" src={item.src} alt={item.alt} draggable={false} />
          ) : (
            <div
              className="md-lightbox__svg"
              dangerouslySetInnerHTML={{ __html: sanitizeSvg(item.svg) }}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
