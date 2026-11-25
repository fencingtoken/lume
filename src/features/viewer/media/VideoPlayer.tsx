import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type SyntheticEvent } from "react";
import clsx from "clsx";
import { Maximize, Minimize, Pause, PictureInPicture2, Play, Repeat, RotateCcw, RotateCw } from "lucide-react";
import { useT } from "@/i18n";
import { Spinner } from "@/ui/Spinner";
import { MediaButton, MediaSeek, SpeedMenu, VolumeControl } from "./MediaControls";
import { SKIP_SECONDS, VIDEO_RATES, clock, focusKindOf, mediaKeyAction } from "./mediaKeys";
import { useMediaTransport } from "./useMediaTransport";

export interface VideoPlayerProps {
  src: string;
  name: string;
  width: number;
  height: number;
  metadataReady: boolean;
  onLoadedMetadata: (event: SyntheticEvent<HTMLVideoElement>) => void;
  onFailure: (code: number) => void;
}

/** Idle time before the control bar hides while playing. */
const CHROME_IDLE_MS = 2000;

type WebkitDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};
type WebkitElement = HTMLElement & { webkitRequestFullscreen?: () => void };
type WebkitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
};

function fullscreenElement(): Element | null {
  const doc = document as WebkitDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function supportsPip(video: WebkitVideo | null): boolean {
  if (!video) return false;
  if (typeof video.webkitSupportsPresentationMode === "function") return video.webkitSupportsPresentationMode("picture-in-picture");
  return Boolean(document.pictureInPictureEnabled) && typeof video.requestPictureInPicture === "function";
}

/**
 * Video preview with its own control bar (no native controls: WebKit's native
 * menus pop up at the window top under the overlay title bar). The bar
 * overlays the picture, auto-hides while playing and stays while paused, while
 * a menu or popover is open, while scrubbing, or while a control has keyboard focus.
 */
export function VideoPlayer({ src, name, width, height, metadataReady, onLoadedMetadata, onFailure }: VideoPlayerProps) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const transport = useMediaTransport(videoRef, { durationHint: 0, onFailure });
  const { playing, currentTime, duration, scrubbing } = transport;

  const [idle, setIdle] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [focusVisible, setFocusVisible] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pip, setPip] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const idleTimer = useRef<number | null>(null);

  const pinned = !playing || menuOpen || volumeOpen || scrubbing || focusVisible;
  const chromeShown = pinned || !idle;

  const poke = useCallback(() => {
    setIdle(false);
    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), CHROME_IDLE_MS);
  }, []);

  // Restart the countdown whenever the bar stops being pinned (play starts,
  // a menu closes), so it hides 2 s later rather than at once.
  useEffect(() => {
    if (!pinned) poke();
  }, [pinned, poke]);

  useEffect(
    () => () => {
      if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    },
    [],
  );

  useEffect(() => {
    const video = videoRef.current as WebkitVideo | null;
    setPipSupported(supportsPip(video));
    const onFullscreen = () => setFullscreen(fullscreenElement() === wrapRef.current);
    const onPip = () =>
      setPip(document.pictureInPictureElement === video || video?.webkitPresentationMode === "picture-in-picture");
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("webkitfullscreenchange", onFullscreen);
    video?.addEventListener("enterpictureinpicture", onPip);
    video?.addEventListener("leavepictureinpicture", onPip);
    video?.addEventListener("webkitpresentationmodechanged", onPip);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("webkitfullscreenchange", onFullscreen);
      video?.removeEventListener("enterpictureinpicture", onPip);
      video?.removeEventListener("leavepictureinpicture", onPip);
      video?.removeEventListener("webkitpresentationmodechanged", onPip);
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    const wrap = wrapRef.current as WebkitElement | null;
    const video = videoRef.current as WebkitVideo | null;
    const doc = document as WebkitDocument;
    if (fullscreenElement()) {
      if (doc.exitFullscreen) void doc.exitFullscreen().catch(() => undefined);
      else doc.webkitExitFullscreen?.();
      return;
    }
    // Element fullscreen keeps this bar; the native video fullscreen is the
    // fallback for webviews without the element API.
    if (wrap && document.fullscreenEnabled && wrap.requestFullscreen) {
      void wrap.requestFullscreen().catch(() => video?.webkitEnterFullscreen?.());
    } else if (wrap?.webkitRequestFullscreen) {
      wrap.webkitRequestFullscreen();
    } else {
      video?.webkitEnterFullscreen?.();
    }
  }, []);

  const togglePip = useCallback(() => {
    const video = videoRef.current as WebkitVideo | null;
    if (!video) return;
    if (typeof video.webkitSetPresentationMode === "function") {
      video.webkitSetPresentationMode(video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture");
    } else if (document.pictureInPictureElement === video) {
      void document.exitPictureInPicture().catch(() => undefined);
    } else {
      void video.requestPictureInPicture?.().catch(() => undefined);
    }
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (menuOpen || !metadataReady) return;
    const action = mediaKeyAction(event, focusKindOf(event.target), "video");
    if (!action) return;
    event.preventDefault();
    if (action.type === "fullscreen") toggleFullscreen();
    else transport.perform(action);
    poke();
  };

  const ratio = width > 0 && height > 0 ? width / height : 16 / 9;
  const style = { "--media-ar": String(ratio) } as CSSProperties;
  const back = t("media.skipBack", { seconds: SKIP_SECONDS });
  const forward = t("media.skipForward", { seconds: SKIP_SECONDS });
  const playLabel = playing ? t("media.pause") : t("media.play");

  return (
    <div className="media-video">
      <div
        ref={wrapRef}
        className="media-player"
        role="group"
        aria-label={t("media.videoPlayer")}
        tabIndex={0}
        style={style}
        data-chrome={chromeShown ? "shown" : "hidden"}
        data-playing={playing ? "true" : "false"}
        data-fullscreen={fullscreen ? "true" : "false"}
        onKeyDown={onKeyDown}
        onPointerMove={poke}
        onPointerLeave={() => {
          if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
          setIdle(true);
        }}
        onFocus={(event) => {
          if (event.target !== event.currentTarget && event.target.matches(":focus-visible")) setFocusVisible(true);
        }}
        onBlur={() => setFocusVisible(false)}
      >
        <video
          ref={videoRef}
          className={clsx("media-video__el", metadataReady && "is-ready")}
          src={src}
          playsInline
          preload="metadata"
          aria-label={name}
          onClick={() => {
            wrapRef.current?.focus({ preventScroll: true });
            if (metadataReady) transport.toggle();
          }}
          onDoubleClick={toggleFullscreen}
          onLoadedMetadata={onLoadedMetadata}
          onError={(event) => onFailure(event.currentTarget.error?.code ?? 0)}
          {...transport.events}
        />

        {metadataReady && !playing ? (
          <button type="button" className="media-player__big" tabIndex={-1} aria-hidden="true" onClick={transport.toggle}>
            <Play size={26} fill="currentColor" strokeWidth={0} />
          </button>
        ) : null}

        {metadataReady ? null : (
          <div className="media-loading" role="status">
            <Spinner size={15} />
            <span>{t("media.loading")}</span>
          </div>
        )}

        <div className="media-player__chrome">
          <MediaSeek className="media-player__seek" transport={transport} label={t("media.seek")} disabled={!metadataReady} showBuffered />
          <div className="media-player__bar">
            <MediaButton className="media-player__play" label={playLabel} disabled={!metadataReady} onClick={transport.toggle}>
              {playing ? (
                <Pause size={18} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              ) : (
                <Play size={18} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              )}
            </MediaButton>
            <MediaButton className="media-skip media-player__back" icon={RotateCcw} iconSize={20} label={back} disabled={!metadataReady} onClick={() => transport.skip(-SKIP_SECONDS)}>
              <span className="media-skip__num" aria-hidden="true">{SKIP_SECONDS}</span>
            </MediaButton>
            <MediaButton className="media-skip media-player__forward" icon={RotateCw} iconSize={20} label={forward} disabled={!metadataReady} onClick={() => transport.skip(SKIP_SECONDS)}>
              <span className="media-skip__num" aria-hidden="true">{SKIP_SECONDS}</span>
            </MediaButton>
            <span className="media-player__time" aria-hidden="true">
              <span>{clock(currentTime)}</span>
              <span className="media-player__time-sep">/</span>
              <span>{clock(duration)}</span>
            </span>
            <span className="media-player__spacer" />
            <SpeedMenu rates={VIDEO_RATES} rate={transport.rate} onChange={transport.setRate} container={fullscreen ? wrapRef.current : null} onOpenChange={setMenuOpen} />
            <MediaButton className="media-player__loop" icon={Repeat} label={t("media.loop")} pressed={transport.loop} disabled={!metadataReady} onClick={transport.toggleLoop} />
            <VolumeControl transport={transport} onOpenChange={setVolumeOpen} />
            {pipSupported ? (
              <MediaButton className="media-player__pip" icon={PictureInPicture2} label={pip ? t("media.exitPip") : t("media.pip")} pressed={pip} disabled={!metadataReady} onClick={togglePip} />
            ) : null}
            <MediaButton
              className="media-player__fullscreen"
              icon={fullscreen ? Minimize : Maximize}
              label={fullscreen ? t("media.exitFullscreen") : t("media.fullscreen")}
              onClick={toggleFullscreen}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
