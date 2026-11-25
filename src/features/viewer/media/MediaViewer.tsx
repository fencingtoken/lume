import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import clsx from "clsx";
import { ExternalLink, FileWarning, Film, Lock, Music, RefreshCw } from "lucide-react";
import type { ViewerProps } from "@/types";
import { useT } from "@/i18n";
import { fileUrl, openPath } from "@/lib/ipc";
import { viewerKindForPath } from "@/lib/language";
import { LUME_SCHEME_TYPES, servedByFileProtocol } from "@/lib/lumeScheme";
import { isTauri } from "@/lib/platform";
import { Button } from "@/ui/Button";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";
import { fetchSlice } from "../shared/rangeFetch";
import { formatDuration } from "../shared/utils";
import { useBinaryBlob } from "../shared/useBinaryFile";
import { AudioPlayer } from "./AudioPlayer";
import { ID3_PREFIX_BYTES, parseId3, type AudioTags } from "./id3";
import { shouldFallBackToBlob, type StreamProbe } from "./streamFallback";
import { VideoPlayer } from "./VideoPlayer";
import "../shared/office.css";
import "./media.css";
import { LineIcon } from "@/ui/icon";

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
  // Types lume:// streams send the same Content-Type as the native handler.
  ...Object.fromEntries(
    Object.entries(LUME_SCHEME_TYPES)
      .filter(([, type]) => type.mime.startsWith("video/") || type.mime.startsWith("audio/"))
      .map(([ext, type]) => [ext, type.mime]),
  ),
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  "3gp": "video/3gpp",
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

  // In the app, media streams from lume://: WebKit sends its own Range
  // requests, so file size is no limit. When the stream itself fails (see
  // shouldFallBackToBlob) the file is read once more into a Blob, the only path
  // the browser mock has.
  const [streamFailed, setStreamFailed] = useState(false);
  const [probe, setProbe] = useState<StreamProbe>("pending");
  const streaming = isTauri && servedByFileProtocol(path) && !streamFailed;
  const streamUrl = streaming ? fileUrl(path) : null;
  const [streamSize, setStreamSize] = useState(0);

  const file = useBinaryBlob(streaming ? null : path);
  const readyBlob = file.status === "ready" ? file.blob : null;
  const readyMime = file.status === "ready" ? file.mime : "";
  const readyName = file.status === "ready" ? file.name : "";
  const readySize = streaming ? streamSize : file.status === "ready" ? file.size : 0;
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
    if (!readyBlob) {
      setObjectUrl(null);
      return;
    }
    const type = resolveMime(readyName, readyMime, isVideo);
    // slice() only re-types the Blob; the media data is shared, not copied.
    const url = URL.createObjectURL(
      readyBlob.type === type ? readyBlob : readyBlob.slice(0, readyBlob.size, type),
    );
    setMeta(null);
    setMetadataReady(false);
    setFailure(null);
    setObjectUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [readyBlob, readyMime, readyName, isVideo]);

  // One byte is enough to learn the size from Content-Range.
  // Its outcome also tells a failing source apart from a format WebKit cannot play.
  useEffect(() => {
    if (!streamUrl) return;
    const controller = new AbortController();
    setProbe("pending");
    fetchSlice(streamUrl, 0, 0, { signal: controller.signal }).then(
      (slice) => {
        setStreamSize(slice.total);
        setProbe("ok");
      },
      () => {
        if (!controller.signal.aborted) setProbe("failed");
      },
    );
    return () => controller.abort();
  }, [streamUrl]);

  // A failed probe is a failed source, also when the element reported first.
  useEffect(() => {
    if (!streaming || probe !== "failed") return;
    setMeta(null);
    setMetadataReady(false);
    setFailure(null);
    setStreamFailed(true);
  }, [streaming, probe]);

  const mediaUrl = streamUrl ?? objectUrl;

  // Embedded title/artist/album for the audio title line (ID3v2 only).
  const [tags, setTags] = useState<AudioTags | null>(null);
  useEffect(() => {
    setTags(null);
    if (isVideo) return;
    const controller = new AbortController();
    const prefix = readyBlob
      ? readyBlob
          .slice(0, ID3_PREFIX_BYTES)
          .arrayBuffer()
          .then((buffer) => new Uint8Array(buffer))
      : streamUrl
        ? fetchSlice(streamUrl, 0, ID3_PREFIX_BYTES - 1, { signal: controller.signal }).then((slice) => slice.bytes)
        : null;
    prefix?.then(
      (bytes) => {
        if (!controller.signal.aborted) setTags(parseId3(bytes));
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [isVideo, readyBlob, streamUrl]);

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

  const reportFailure = useCallback(
    (code: number) => {
      setMetadataReady(false);
      if (streaming && shouldFallBackToBlob(code, probe)) {
        // A failed stream falls back to the Blob path once.
        setMeta(null);
        setStreamFailed(true);
        return;
      }
      setFailure({ code });
    },
    [streaming, probe],
  );

  let phase: MediaPhase = "loading";
  if (file.status === "error" || failure) phase = "failed";
  else if (mediaUrl) phase = metadataReady ? "ready" : "metadata";

  const dimensions = dimensionsLabel(meta);
  const duration = durationLabel(meta?.duration);
  const sizeLabel = readySize > 0 ? formatBytes(readySize) : "—";

  return (
    <div className="media-root office-root" data-media-kind={isVideo ? "video" : "audio"} data-media-state={phase}>
      <div className="office-toolbar media-toolbar">
        <div className="office-toolbar__title media-toolbar__title">
          {isVideo ? (
            <LineIcon icon={Film} size={14} className="media-toolbar__icon" aria-hidden="true" />
          ) : (
            <LineIcon icon={Music} size={14} className="media-toolbar__icon" aria-hidden="true" />
          )}
          <span className="office-toolbar__name" title={path || name}>
            {name}
          </span>
          <span className="media-badge">{formatLabel}</span>
        </div>

        <div className="media-toolbar__facts">
          <span className="office-toolbar__meta" title={t("media.size")}>
            {sizeLabel}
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
          <LineIcon icon={Lock} size={12} aria-hidden="true" />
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
              <LineIcon icon={FileWarning} size={20} aria-hidden="true" />
            </div>
            <div className="office-state__title">{t("media.error")}</div>
            <div className="office-state__detail">{errorDetail(t, failure, binaryError)}</div>
            <div className="office-state__actions">
              <Button size="sm" variant="soft" onClick={retry}>
                <LineIcon icon={RefreshCw} size={14} />
                {t("common.retry")}
              </Button>
              <Button size="sm" variant="ghost" onClick={openDefaultApp}>
                <LineIcon icon={ExternalLink} size={14} />
                {t("media.openExternal")}
              </Button>
            </div>
          </div>
        ) : !mediaUrl ? (
          <div className="office-state media-state" role="status" aria-live="polite">
            <div className="office-state__icon">
              <Spinner size={19} />
            </div>
            <div className="office-state__title">{t("media.loading")}</div>
            <div className="office-state__detail">{name}</div>
          </div>
        ) : isVideo ? (
          <VideoPlayer
            key={mediaUrl}
            src={mediaUrl}
            name={name}
            width={meta?.width ?? 0}
            height={meta?.height ?? 0}
            metadataReady={metadataReady}
            onLoadedMetadata={onLoadedMetadata}
            onFailure={reportFailure}
          />
        ) : (
          <AudioPlayer
            key={mediaUrl}
            src={mediaUrl}
            name={name}
            path={path}
            tags={tags}
            durationSeconds={meta?.duration ?? 0}
            metadataReady={metadataReady}
            onLoadedMetadata={onLoadedMetadata}
            onFailure={reportFailure}
          />
        )}
      </div>
    </div>
  );
}
