import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import clsx from "clsx";
import { ExternalLink, FileWarning, Film, Lock, Music, RefreshCw } from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { openPath } from "@/lib/ipc";
import { viewerKindForPath } from "@/lib/language";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { base64ToBlob, formatDuration } from "../office/utils";
import { useBinaryFile } from "../office/useBinaryFile";
import "../office/office.css";
import "./media.css";

/** Rendered media never loads on its own; the reader decides when to play. */
type MediaPhase = "loading" | "metadata" | "ready" | "failed";

interface MediaMeta {
  duration: number;
  width: number;
  height: number;
}

interface PlaybackFailure {
  /** MediaError.code from the media element (0 when unavailable). */
  code: number;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  aac: "audio/aac",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  opus: "audio/ogg",
  wma: "audio/x-ms-wma",
  aiff: "audio/aiff",
};

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** Blob URLs need a concrete MIME type; fall back to the extension when Rust reports octet-stream. */
function resolveMime(name: string, declared: string, video: boolean): string {
  if (declared && declared !== "application/octet-stream" && declared !== "binary/octet-stream") {
    return declared;
  }
  return MIME_BY_EXTENSION[extensionOf(name)] ?? (video ? "video/mp4" : "audio/mpeg");
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return bytes + " B";
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return value.toFixed(value >= 100 ? 0 : 1) + " " + units[index];
}

function durationLabel(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return "—";
  if (seconds >= 3600) {
    const total = Math.round(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0");
  }
  return formatDuration(seconds);
}

function dimensionsLabel(meta: MediaMeta | null): string {
  if (!meta || !meta.width || !meta.height) return "";
  return meta.width + " × " + meta.height;
}

function errorDetail(
  t: ReturnType<typeof useT>,
  failure: PlaybackFailure | null,
  binaryError: string | null,
): string {
  if (binaryError) return binaryError;
  // MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED: the container or codec cannot be decoded.
  if (failure?.code === 4) return t("media.unsupported");
  return t("media.codec");
}

export function MediaViewer({ tab }: ViewerProps) {
  const t = useT();
  const path = tab.target.kind === "file" ? tab.target.path : "";
  const isVideo = viewerKindForPath(path) === "video";

  const file = useBinaryFile(path, undefined, { keepBase64: true });
  const readyBase64 = file.status === "ready" ? file.base64 : null;
  const readyMime = file.status === "ready" ? file.mime : "";
  const readyName = file.status === "ready" ? file.name : "";
  const readySize = file.status === "ready" ? file.size : 0;
  const binaryError = file.status === "error" ? file.error : null;

  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [meta, setMeta] = useState<MediaMeta | null>(null);
  const [metadataReady, setMetadataReady] = useState(false);
  const [failure, setFailure] = useState<PlaybackFailure | null>(null);

  const name = readyName || tab.title;
  const extension = extensionOf(name);
  const formatLabel = extension ? extension.toUpperCase() : isVideo ? "VIDEO" : "AUDIO";

  // One Blob URL per read. It is revoked when the file changes and on unmount, so a
  // large video is never kept alive twice.
  useEffect(() => {
    if (!readyBase64) {
      setObjectUrl(null);
      return;
    }
    const url = URL.createObjectURL(
      base64ToBlob(readyBase64, resolveMime(readyName, readyMime, isVideo)),
    );
    setMeta(null);
    setMetadataReady(false);
    setFailure(null);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [readyBase64, readyMime, readyName, isVideo]);

  const reload = file.reload;
  const retry = useCallback(() => {
    setFailure(null);
    setMeta(null);
    setMetadataReady(false);
    reload();
  }, [reload]);

  const openDefaultApp = useCallback(() => {
    if (path) void openPath(path).catch(() => undefined);
  }, [path]);

  const onLoadedMetadata = useCallback((event: SyntheticEvent<HTMLMediaElement>) => {
    const element = event.currentTarget;
    const duration = Number.isFinite(element.duration) ? element.duration : 0;
    setMeta({
      duration,
      width: element instanceof HTMLVideoElement ? element.videoWidth : 0,
      height: element instanceof HTMLVideoElement ? element.videoHeight : 0,
    });
    setMetadataReady(true);
    setFailure(null);
  }, []);

  const onMediaError = useCallback((event: SyntheticEvent<HTMLMediaElement>) => {
    setFailure({ code: event.currentTarget.error?.code ?? 0 });
    setMetadataReady(false);
  }, []);

  let phase: MediaPhase = "loading";
  if (file.status === "error" || failure) phase = "failed";
  else if (objectUrl) phase = metadataReady ? "ready" : "metadata";

  const dimensions = dimensionsLabel(meta);
  const duration = durationLabel(meta?.duration);

  return (
    <div className="media-root office-root" data-media-kind={isVideo ? "video" : "audio"} data-media-state={phase}>
      <div className="office-toolbar media-toolbar">
        <div className="office-toolbar__title media-toolbar__title">
          {isVideo ? (
            <Film size={14} className="media-toolbar__icon" aria-hidden="true" />
          ) : (
            <Music size={14} className="media-toolbar__icon" aria-hidden="true" />
          )}
          <span className="office-toolbar__name" title={path || name}>
            {name}
          </span>
          <span className="media-badge">{formatLabel}</span>
        </div>

        <div className="media-toolbar__facts">
          <span className="office-toolbar__meta" title={t("media.size")}>
            {readySize > 0 ? formatBytes(readySize) : "—"}
          </span>
          <span className="media-dot" aria-hidden="true" />
          <span className="office-toolbar__meta" title={t("media.duration")}>
            {duration}
          </span>
          {isVideo && dimensions ? (
            <>
              <span className="media-dot" aria-hidden="true" />
              <span className="office-toolbar__meta">{dimensions}</span>
            </>
          ) : null}
        </div>

        <div className="office-toolbar__spacer" />

        <span className="media-toolbar__readonly">
          <Lock size={11} aria-hidden="true" />
          {t("media.readOnly")}
        </span>
        <IconButton
          icon={ExternalLink}
          size="sm"
          label={t("media.openExternal")}
          tip={t("media.openExternal")}
          onClick={openDefaultApp}
        />
      </div>

      <div
        className={clsx("office-stage", "media-stage", isVideo ? "media-stage--video" : "media-stage--audio")}
        aria-busy={phase === "loading" || phase === "metadata"}
      >
        {binaryError || failure ? (
          <div className="office-state media-state" role="alert">
            <div className="office-state__icon">
              <FileWarning size={22} strokeWidth={1.6} aria-hidden="true" />
            </div>
            <div className="office-state__title">{t("media.error")}</div>
            <div className="office-state__detail">{errorDetail(t, failure, binaryError)}</div>
            <div className="office-state__actions">
              <Button size="sm" variant="soft" onClick={retry}>
                <RefreshCw size={13} />
                {t("common.retry")}
              </Button>
              <Button size="sm" variant="ghost" onClick={openDefaultApp}>
                <ExternalLink size={13} />
                {t("media.openExternal")}
              </Button>
            </div>
          </div>
        ) : !objectUrl ? (
          <div className="office-state media-state" role="status" aria-live="polite">
            <div className="office-state__icon">
              <Spinner size={19} />
            </div>
            <div className="office-state__title">{t("media.loading")}</div>
            <div className="office-state__detail">{name}</div>
          </div>
        ) : isVideo ? (
          <div className="media-video">
            <video
              key={objectUrl}
              className={clsx("media-video__el", metadataReady && "is-ready")}
              src={objectUrl}
              controls
              playsInline
              preload="metadata"
              aria-label={name}
              onLoadedMetadata={onLoadedMetadata}
              onError={onMediaError}
            />
            {metadataReady ? null : (
              <div className="media-loading" role="status">
                <Spinner size={15} />
                <span>{t("media.loading")}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="media-audio">
            <div className="media-audio-card">
              <div className="media-audio-card__art" aria-hidden="true">
                <Music size={27} strokeWidth={1.6} />
              </div>
              <div className="media-audio-card__body">
                <div className="media-audio-card__eyebrow">{t("media.audioCard")}</div>
                <div className="media-audio-card__title" title={path || name}>
                  {name}
                </div>
                <div className="media-audio-card__meta">
                  <span>{formatLabel}</span>
                  <span className="media-dot" aria-hidden="true" />
                  <span>{readySize > 0 ? formatBytes(readySize) : "—"}</span>
                  <span className="media-dot" aria-hidden="true" />
                  <span>{duration}</span>
                </div>
                <audio
                  key={objectUrl}
                  className="media-audio-card__player"
                  src={objectUrl}
                  controls
                  preload="metadata"
                  aria-label={name}
                  onLoadedMetadata={onLoadedMetadata}
                  onError={onMediaError}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
