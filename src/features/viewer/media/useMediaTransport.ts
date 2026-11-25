import { useCallback, useRef, useState, type RefObject } from "react";
import type { MediaKeyAction } from "./mediaKeys";

export interface MediaTransport {
  playing: boolean;
  currentTime: number;
  /** Seconds; 0 until known. */
  duration: number;
  /** End of the buffered range that contains the play position, in seconds. */
  bufferedEnd: number;
  volume: number;
  muted: boolean;
  /** Effective level: 0 when muted. */
  level: number;
  rate: number;
  loop: boolean;
  toggle: () => void;
  seekTo: (seconds: number) => void;
  skip: (seconds: number) => void;
  setRate: (rate: number) => void;
  toggleLoop: () => void;
  toggleMute: () => void;
  setLevel: (level: number) => void;
  /** Runs a keyboard action; fullscreen is left to the caller. Returns whether it was handled. */
  perform: (action: MediaKeyAction) => boolean;
  scrubbing: boolean;
  setScrubbing: (scrubbing: boolean) => void;
  /** Spread onto the <audio>/<video> element. */
  events: {
    onPlay: () => void;
    onPause: () => void;
    onEnded: () => void;
    onTimeUpdate: () => void;
    onVolumeChange: () => void;
    onRateChange: () => void;
    onProgress: () => void;
    onDurationChange: () => void;
  };
}

function finite(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * One transport over a media element for both players. React state only follows
 * element events; timeupdate is throttled to ~4 Hz, and nothing animates from it.
 */
export function useMediaTransport(
  ref: RefObject<HTMLMediaElement | null>,
  { durationHint, onFailure }: { durationHint: number; onFailure: (code: number) => void },
): MediaTransport {
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [elementDuration, setElementDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRateState] = useState(1);
  const [loop, setLoop] = useState(false);
  const [scrubbing, setScrubbingState] = useState(false);
  const scrubbingRef = useRef(false);
  const lastTick = useRef(0);
  const lastAudible = useRef(1);

  const duration = finite(elementDuration) || finite(durationHint);

  const total = useCallback(() => finite(ref.current?.duration) || duration, [ref, duration]);

  const seekTo = useCallback(
    (next: number) => {
      const element = ref.current;
      const end = total();
      const clamped = Math.max(0, end > 0 ? Math.min(end, next) : next);
      setCurrentTime(clamped);
      if (element) element.currentTime = clamped;
    },
    [ref, total],
  );

  const toggle = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    if (element.paused) {
      const end = total();
      if (element.ended || (end > 0 && element.currentTime >= end - 0.15)) {
        element.currentTime = 0;
        setCurrentTime(0);
      }
      void element.play().catch((error: unknown) => {
        // AbortError: a pause or a new source interrupted play(); not a failure.
        if (error instanceof DOMException && error.name === "AbortError") return;
        onFailure(0);
      });
    } else {
      element.pause();
    }
  }, [ref, total, onFailure]);

  const skip = useCallback((seconds: number) => seekTo((ref.current?.currentTime ?? 0) + seconds), [ref, seekTo]);

  const setRate = useCallback(
    (next: number) => {
      const element = ref.current;
      setRateState(next);
      if (element) {
        element.defaultPlaybackRate = next;
        element.playbackRate = next;
      }
    },
    [ref],
  );

  const toggleLoop = useCallback(() => {
    const element = ref.current;
    const next = !(element?.loop ?? loop);
    if (element) element.loop = next;
    setLoop(next);
  }, [ref, loop]);

  const setLevel = useCallback(
    (next: number) => {
      const element = ref.current;
      const clamped = Math.max(0, Math.min(1, Math.round(next * 100) / 100));
      setVolume(clamped);
      setMuted(false);
      if (clamped > 0) lastAudible.current = clamped;
      if (element) {
        element.volume = clamped;
        element.muted = false;
      }
    },
    [ref],
  );

  const toggleMute = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    // Unmute also restores an audible level when the slider sits at 0, so the
    // button never becomes a no-op.
    if (element.muted || element.volume === 0) {
      const restored = element.volume === 0 ? lastAudible.current || 0.5 : element.volume;
      element.muted = false;
      element.volume = restored;
      setMuted(false);
      setVolume(restored);
      return;
    }
    element.muted = true;
    setMuted(true);
  }, [ref]);

  const level = muted ? 0 : volume;

  const perform = useCallback(
    (action: MediaKeyAction): boolean => {
      switch (action.type) {
        case "toggle":
          toggle();
          return true;
        case "skip":
          skip(action.seconds);
          return true;
        case "volume":
          setLevel(level + action.delta);
          return true;
        case "mute":
          toggleMute();
          return true;
        default:
          return false;
      }
    },
    [toggle, skip, setLevel, level, toggleMute],
  );

  const setScrubbing = useCallback((next: boolean) => {
    scrubbingRef.current = next;
    setScrubbingState(next);
  }, []);

  const readBuffered = () => {
    const element = ref.current;
    if (!element) return;
    const ranges = element.buffered;
    let end = 0;
    for (let index = 0; index < ranges.length; index += 1) {
      if (ranges.start(index) <= element.currentTime + 0.5) end = Math.max(end, ranges.end(index));
    }
    setBufferedEnd(end);
  };

  const events: MediaTransport["events"] = {
    onPlay: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onEnded: () => {
      setPlaying(false);
      setCurrentTime(finite(ref.current?.duration));
    },
    onTimeUpdate: () => {
      const element = ref.current;
      if (!element || scrubbingRef.current) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (now - lastTick.current < 220) return;
      lastTick.current = now;
      setCurrentTime(element.currentTime);
      readBuffered();
    },
    onVolumeChange: () => {
      const element = ref.current;
      if (!element) return;
      setMuted(element.muted);
      setVolume(element.volume);
    },
    onRateChange: () => {
      const element = ref.current;
      if (element) setRateState(element.playbackRate);
    },
    onProgress: readBuffered,
    onDurationChange: () => setElementDuration(finite(ref.current?.duration)),
  };

  return {
    playing,
    currentTime: duration > 0 ? Math.min(currentTime, duration) : currentTime,
    duration,
    bufferedEnd,
    volume,
    muted,
    level,
    rate,
    loop,
    toggle,
    seekTo,
    skip,
    setRate,
    toggleLoop,
    toggleMute,
    setLevel,
    perform,
    scrubbing,
    setScrubbing,
    events,
  };
}
