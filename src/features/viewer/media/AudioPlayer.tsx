import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { ExternalLink, Lock, Music, Pause, Play, Volume1, Volume2, VolumeX } from "lucide-react";
import { useT } from "@/i18n";
import { IconButton } from "@/ui/IconButton";
import { Spinner } from "@/ui/Spinner";

export interface AudioPlayerProps {
  /** lume:// stream, or a Blob URL that MediaViewer revokes when the file changes or the view unmounts. */
  src: string;
  name: string;
  path: string;
  formatLabel: string;
  sizeLabel: string;
  durationLabel: string;
  durationSeconds: number;
  metadataReady: boolean;
  onLoadedMetadata: (event: SyntheticEvent<HTMLAudioElement>) => void;
  /** MediaError.code (0 when unknown); the viewer swaps the stage for its error state. */
  onFailure: (code: number) => void;
  onOpenExternal: () => void;
}

/** clock() is the seek readout; the toolbar/duration chip use the shared label. */
function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(rest).padStart(2, "0");
  return minutes + ":" + String(rest).padStart(2, "0");
}

/**
 * Turntable audio preview. The vinyl is one compositor-only rotation
 * (animation-play-state), so pausing freezes at the current angle and resuming
 * continues from it. React state only changes on transport events: timeupdate is
 * throttled to ~4 Hz and never drives the record.
 */
export function AudioPlayer({
  src,
  name,
  path,
  formatLabel,
  sizeLabel,
  durationLabel,
  durationSeconds,
  metadataReady,
  onLoadedMetadata,
  onFailure,
  onOpenExternal,
}: AudioPlayerProps) {
  const t = useT();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const scrubbing = useRef(false);
  const lastTick = useRef(0);
  const lastAudibleVolume = useRef(1);

  const duration = durationSeconds > 0 && Number.isFinite(durationSeconds) ? durationSeconds : 0;
  const shownTime = Math.min(currentTime, duration > 0 ? duration : currentTime);
  const seekPercent = duration > 0 ? Math.min(100, Math.max(0, (shownTime / duration) * 100)) : 0;
  const level = muted ? 0 : volume;
  const volumePercent = Math.round(level * 100);

  const togglePlayback = useCallback(() => {
    const element = audioRef.current;
    if (!element) return;
    if (element.paused) {
      const total = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : duration;
      if (element.ended || (total > 0 && element.currentTime >= total - 0.15)) {
        element.currentTime = 0;
        setCurrentTime(0);
      }
      void element.play().catch(() => onFailure(0));
    } else {
      element.pause();
    }
  }, [duration, onFailure]);

  const seekTo = useCallback(
    (next: number) => {
      const element = audioRef.current;
      const total =
        element && Number.isFinite(element.duration) && element.duration > 0 ? element.duration : duration;
      const clamped = Math.max(0, Math.min(total, next));
      setCurrentTime(clamped);
      if (element) element.currentTime = clamped;
    },
    [duration],
  );

  const onSeekInput = (event: ChangeEvent<HTMLInputElement>) => {
    seekTo(Number(event.currentTarget.value));
  };

  const onSeekKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    seekTo(shownTime + (event.key === "ArrowRight" ? 5 : -5));
  };

  const applyVolume = (next: number) => {
    const element = audioRef.current;
    const clamped = Math.max(0, Math.min(1, next));
    setVolume(clamped);
    setMuted(false);
    if (clamped > 0) lastAudibleVolume.current = clamped;
    if (element) {
      element.volume = clamped;
      element.muted = false;
    }
  };

  const onVolumeInput = (event: ChangeEvent<HTMLInputElement>) => {
    applyVolume(Number(event.currentTarget.value));
  };

  const onVolumeKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    applyVolume(level + (event.key === "ArrowRight" ? 0.05 : -0.05));
  };

  const toggleMute = () => {
    const element = audioRef.current;
    if (!element) return;
    // Unmute also restores an audible level when the slider sits at 0, so the
    // button never becomes a no-op.
    if (element.muted || element.volume === 0) {
      const restored = element.volume === 0 ? lastAudibleVolume.current || 0.5 : element.volume;
      element.muted = false;
      element.volume = restored;
      setMuted(false);
      setVolume(restored);
      return;
    }
    element.muted = true;
    setMuted(true);
  };

  const onTimeUpdate = () => {
    const element = audioRef.current;
    if (!element || scrubbing.current) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (now - lastTick.current < 220) return;
    lastTick.current = now;
    setCurrentTime(element.currentTime);
  };

  const onAudioError = (event: SyntheticEvent<HTMLAudioElement>) => {
    onFailure(event.currentTarget.error?.code ?? 0);
  };

  // The stage can be narrow in a wide window (split view, both sidebars open),
  // so the record/panel arrangement follows the pane width, not a media query.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    // Measure before the first paint so a narrow pane never flashes the wide
    // row layout for a frame.
    const apply = (width = root.clientWidth) => setCompact(width < 560);
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => apply(entries[0]?.contentRect.width));
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const seekStyle = { "--media-fill": seekPercent + "%" } as CSSProperties;
  const volumeStyle = { "--media-fill": volumePercent + "%" } as CSSProperties;
  const muteLabel = muted || volume === 0 ? t("media.unmute") : t("media.mute");
  const VolumeIcon = level === 0 ? VolumeX : level < 0.5 ? Volume1 : Volume2;

  return (
    <div
      ref={rootRef}
      className="media-audio"
      data-playing={playing ? "true" : "false"}
      data-ready={metadataReady ? "true" : "false"}
      data-compact={compact ? "true" : "false"}
    >
      <div className="media-audio__inner">
        <div className="media-audio__art">
          <div className="vinyl" role="img" aria-label={t("media.discAria")}>
            <div className="vinyl__disc" aria-hidden="true">
              <span className="vinyl__sheen" />
              <span className="vinyl__stamp" />
            </div>
            <div className="vinyl__label">
              <Music className="vinyl__note" aria-hidden="true" />
              <span className="vinyl__label-name" title={name}>
                {name}
              </span>
              <span className="vinyl__label-format">{formatLabel}</span>
            </div>
            <div className="vinyl__arm" aria-hidden="true">
              <span className="vinyl__pivot" />
              <span className="vinyl__rod" />
              <span className="vinyl__stylus" />
            </div>
          </div>
        </div>

        <div className="media-audio__panel">
          <p className="media-audio__eyebrow">
            <span className="media-audio__dot" aria-hidden="true" />
            <span>{t("media.localAudio")}</span>
            <span className="media-audio__sep" aria-hidden="true">
              ·
            </span>
            <span className="media-audio__now">{t("media.nowPlaying")}</span>
          </p>

          <h1 className="media-audio__title" title={path || name}>
            {name}
          </h1>

          <div className="media-audio__chips">
            <span className="media-audio__chip" title={t("media.format")}>
              {formatLabel}
            </span>
            <span className="media-audio__chip" title={t("media.size")}>
              {sizeLabel}
            </span>
            <span className="media-audio__chip" title={t("media.duration")}>
              {durationLabel}
            </span>
          </div>

          <div className="media-audio__transport">
            <button
              type="button"
              className="media-audio__play"
              onClick={togglePlayback}
              disabled={!metadataReady}
              aria-label={playing ? t("media.pause") : t("media.play")}
              aria-pressed={playing}
            >
              {!metadataReady ? (
                <Spinner size={20} />
              ) : playing ? (
                <Pause size={22} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              ) : (
                <Play className="media-audio__play-icon" size={22} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              )}
            </button>

            <div className="media-audio__timeline">
              <input
                type="range"
                className="media-audio__seek"
                min={0}
                max={duration || 0}
                step={0.1}
                value={shownTime}
                onChange={onSeekInput}
                onKeyDown={onSeekKeyDown}
                onPointerDown={() => {
                  scrubbing.current = true;
                }}
                onPointerUp={() => {
                  scrubbing.current = false;
                }}
                onPointerCancel={() => {
                  scrubbing.current = false;
                }}
                onBlur={() => {
                  scrubbing.current = false;
                }}
                disabled={!metadataReady || duration <= 0}
                aria-label={t("media.seek")}
                aria-valuetext={clock(shownTime) + " / " + durationLabel}
                style={seekStyle}
              />
              <div className="media-audio__times" aria-hidden="true">
                <span className="media-audio__time">{clock(shownTime)}</span>
                <span className="media-audio__time">{durationLabel}</span>
              </div>
            </div>
          </div>

          <div className="media-audio__volume">
            <IconButton
              className="media-audio__mute"
              icon={VolumeIcon}
              size="sm"
              label={muteLabel}
              tip={muteLabel}
              onClick={toggleMute}
            />
            <input
              type="range"
              className="media-audio__vol"
              min={0}
              max={1}
              step={0.01}
              value={level}
              onChange={onVolumeInput}
              onKeyDown={onVolumeKeyDown}
              aria-label={t("media.volume")}
              aria-valuetext={volumePercent + "%"}
              style={volumeStyle}
            />
            <span className="media-audio__level" aria-hidden="true">
              {volumePercent}
              <span className="media-audio__level-unit">%</span>
            </span>
          </div>

          <div className="media-audio__foot">
            <span className="media-audio__hint">
              <Lock size={11} aria-hidden="true" />
              {t("media.readOnlyHint")}
            </span>
            <button type="button" className="media-audio__external" onClick={onOpenExternal}>
              <ExternalLink size={12} aria-hidden="true" />
              {t("media.openExternal")}
            </button>
          </div>
        </div>
      </div>

      <audio
        ref={audioRef}
        className="media-audio__el"
        src={src}
        preload="metadata"
        onLoadedMetadata={onLoadedMetadata}
        onError={onAudioError}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          const element = audioRef.current;
          if (element) setCurrentTime(element.duration || 0);
        }}
        onTimeUpdate={onTimeUpdate}
        onVolumeChange={() => {
          const element = audioRef.current;
          if (!element) return;
          setMuted(element.muted);
          setVolume(element.volume);
        }}
      />

      <span className="media-audio__sr" role="status" aria-live="polite">
        {playing ? t("media.nowPlaying") : ""}
      </span>
    </div>
  );
}
