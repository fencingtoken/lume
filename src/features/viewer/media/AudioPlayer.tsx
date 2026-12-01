import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type SyntheticEvent,
} from "react";
import { Pause, Play, Repeat, RotateCcw, RotateCw } from "lucide-react";
import { useT } from "@/i18n";
import { Spinner } from "@/ui/Spinner";
import type { AudioTags } from "./id3";
import { MediaButton, MediaSeek, SpeedMenu, VolumeControl } from "./MediaControls";
import { AUDIO_RATES, SKIP_SECONDS, clock, displayTitle, focusKindOf, mediaKeyAction } from "./mediaKeys";
import { useMediaTransport } from "./useMediaTransport";
import { Vinyl } from "./Vinyl";

export interface AudioPlayerProps {
  /** lume:// stream, or a Blob URL that MediaViewer revokes when the file changes or the view unmounts. */
  src: string;
  name: string;
  path: string;
  /** Embedded ID3 text frames, when the file has them. */
  tags: AudioTags | null;
  durationSeconds: number;
  metadataReady: boolean;
  onLoadedMetadata: (event: SyntheticEvent<HTMLAudioElement>) => void;
  /** MediaError.code (0 when unknown); the viewer swaps the stage for its error state. */
  onFailure: (code: number) => void;
}

type AudioLayout = "row" | "stack";

/**
 * Turntable audio preview. The header owns the file facts (name, format, size,
 * duration); this stage owns playback: display title, position and transport.
 * The record is one compositor-only rotation (animation-play-state), so pause
 * freezes it at its angle and play continues from there.
 */
export function AudioPlayer({ src, name, path, tags, durationSeconds, metadataReady, onLoadedMetadata, onFailure }: AudioPlayerProps) {
  const t = useT();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const transport = useMediaTransport(audioRef, { durationHint: durationSeconds, onFailure });
  const { playing, currentTime, duration } = transport;
  const menuOpen = useRef(false);
  const onMenuOpenChange = useCallback((open: boolean) => {
    menuOpen.current = open;
  }, []);

  // The stage can be narrow in a wide window (split view, both sidebars open),
  // so the arrangement follows the pane, not a media query: compact below 620px,
  // a centred column when the pane is taller than wide enough for a row.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  const [layout, setLayout] = useState<AudioLayout>("stack");
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    // Measure before the first paint so a narrow pane never flashes the wide
    // layout for a frame. Compact mode has its own, smaller padding, so the
    // content box would flip the mode back (and forth): decide on the padding
    // box minus the regular padding (media.css: clamp(16px, 2.4vw, 32px)),
    // which does not depend on the mode.
    const apply = () => {
      const pad = 2 * Math.min(32, Math.max(16, window.innerWidth * 0.024));
      const width = root.clientWidth - pad;
      const height = root.clientHeight - pad;
      setCompact(width < 620);
      setLayout(width >= 920 || (width >= 720 && height < 600) ? "row" : "stack");
    };
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => apply());
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (menuOpen.current || !metadataReady) return;
    const action = mediaKeyAction(event, focusKindOf(event.target), "audio");
    if (action && transport.perform(action)) event.preventDefault();
  };

  // A click on the record or empty stage gives the player keyboard focus, so
  // shortcuts work without first tabbing to a control.
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest("button, input, a")) return;
    rootRef.current?.focus({ preventScroll: true });
  };

  const title = tags?.title || displayTitle(name);
  const byline = [tags?.artist, tags?.album].filter(Boolean).join(" · ");
  const tooltip = title === name ? path || name : title + "\n" + (path || name);
  const back = t("media.skipBack", { seconds: SKIP_SECONDS });
  const forward = t("media.skipForward", { seconds: SKIP_SECONDS });

  return (
    <div
      ref={rootRef}
      className="media-audio"
      role="group"
      aria-label={t("media.audioPlayer")}
      tabIndex={-1}
      data-playing={playing ? "true" : "false"}
      data-ready={metadataReady ? "true" : "false"}
      data-compact={compact ? "true" : "false"}
      data-layout={compact ? "stack" : layout}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
    >
      <div className="media-audio__inner">
        <div className="media-audio__art">
          <Vinyl label={t("media.recordAria")} />
        </div>

        <div className="media-audio__panel">
          <div className="media-audio__heading">
            <h1 className="media-audio__title" title={tooltip}>
              {title}
            </h1>
            {byline ? <p className="media-audio__byline">{byline}</p> : null}
          </div>

          <div className="media-audio__progress">
            <span className="media-audio__time" aria-hidden="true">
              {clock(currentTime)}
            </span>
            <MediaSeek className="media-audio__seek" transport={transport} label={t("media.seek")} disabled={!metadataReady} />
            <span className="media-audio__time media-audio__time--total" aria-hidden="true">
              {clock(duration)}
            </span>
          </div>

          <div className="media-audio__transport">
            <div className="media-audio__side">
              <MediaButton
                className="media-audio__loop"
                icon={Repeat}
                label={t("media.loop")}
                pressed={transport.loop}
                disabled={!metadataReady}
                onClick={transport.toggleLoop}
              />
            </div>
            <div className="media-audio__center">
              <MediaButton
                className="media-skip media-audio__back"
                icon={RotateCcw}
                iconSize={24}
                label={back}
                disabled={!metadataReady}
                onClick={() => transport.skip(-SKIP_SECONDS)}
              >
                <span className="media-skip__num" aria-hidden="true">
                  {SKIP_SECONDS}
                </span>
              </MediaButton>
              <button
                type="button"
                className="media-audio__play"
                onClick={transport.toggle}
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
              <MediaButton
                className="media-skip media-audio__forward"
                icon={RotateCw}
                iconSize={24}
                label={forward}
                disabled={!metadataReady}
                onClick={() => transport.skip(SKIP_SECONDS)}
              >
                <span className="media-skip__num" aria-hidden="true">
                  {SKIP_SECONDS}
                </span>
              </MediaButton>
            </div>
            <div className="media-audio__side media-audio__side--end">
              <SpeedMenu rates={AUDIO_RATES} rate={transport.rate} onChange={transport.setRate} onOpenChange={onMenuOpenChange} />
              <VolumeControl transport={transport} />
            </div>
          </div>
        </div>
      </div>

      <audio
        ref={audioRef}
        className="media-audio__el"
        src={src}
        preload="metadata"
        onLoadedMetadata={onLoadedMetadata}
        onError={(event) => onFailure(event.currentTarget.error?.code ?? 0)}
        {...transport.events}
      />

      <span className="media-audio__sr" role="status" aria-live="polite">
        {playing ? t("media.nowPlaying") : ""}
      </span>
    </div>
  );
}
