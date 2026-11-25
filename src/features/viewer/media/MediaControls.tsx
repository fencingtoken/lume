import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { LucideIcon } from "lucide-react";
import { Volume1, Volume2, VolumeX } from "lucide-react";
import { useT } from "@/i18n";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { LineIcon, type IconPx } from "@/ui/icon";
import { NUDGE_SECONDS, SKIP_SECONDS, VOLUME_STEP, clock, rateLabel } from "./mediaKeys";
import type { MediaTransport } from "./useMediaTransport";

/*
 * Controls shared by the audio and video players. Colours come from the
 * surrounding surface (.media-audio on theme tokens, .media-player on the fixed
 * dark video canvas); nothing here hard-codes a theme.
 */

interface MediaButtonProps {
  icon?: LucideIcon;
  iconSize?: IconPx;
  label: string;
  /** Tooltip text; false for none (when a popover takes its place). */
  tip?: string | false;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
  onClick: () => void;
  children?: ReactNode;
}

export function MediaButton({ icon, iconSize = 16, label, tip, pressed, disabled, className, onClick, children }: MediaButtonProps) {
  const tipText = tip === false ? undefined : tip ?? label;
  return (
    <button
      type="button"
      className={clsx("media-btn", className)}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      data-tip={tipText}
      data-tip-pos={tipText ? "top" : undefined}
      onClick={onClick}
    >
      {icon ? <LineIcon icon={icon} size={iconSize} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

interface MediaSeekProps {
  transport: MediaTransport;
  label: string;
  disabled?: boolean;
  className?: string;
  showBuffered?: boolean;
}

/** Range input over a styled track; hover and scrub show the time under the pointer. */
export function MediaSeek({ transport, label, disabled, className, showBuffered }: MediaSeekProps) {
  const { currentTime, duration, bufferedEnd, seekTo, skip, setLevel, level, scrubbing, setScrubbing } = transport;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [hover, setHover] = useState<{ x: number; time: number } | null>(null);
  const fill = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const buffered = showBuffered && duration > 0 ? Math.max(fill, Math.min(100, (bufferedEnd / duration) * 100)) : fill;
  const style = { "--media-fill": fill + "%", "--media-buffered": buffered + "%" } as CSSProperties;

  // A release outside the input still ends the scrub.
  useEffect(() => {
    if (!scrubbing) return;
    const end = () => setScrubbing(false);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [scrubbing, setScrubbing]);

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const input = inputRef.current;
    if (!input || duration <= 0) return;
    const rect = input.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
    setHover({ x: fraction * rect.width, time: fraction * duration });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const step = event.shiftKey ? SKIP_SECONDS : NUDGE_SECONDS;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      skip(event.key === "ArrowRight" ? step : -step);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      setLevel(level + (event.key === "ArrowUp" ? VOLUME_STEP : -VOLUME_STEP));
    }
  };

  const tip = hover ?? (scrubbing && inputRef.current ? { x: (fill / 100) * inputRef.current.clientWidth, time: currentTime } : null);

  return (
    <div
      className={clsx("media-seek", className)}
      style={style}
      data-scrubbing={scrubbing ? "true" : "false"}
      onPointerMove={onPointerMove}
      onPointerLeave={() => setHover(null)}
    >
      <input
        ref={inputRef}
        type="range"
        className="media-seek__input"
        min={0}
        max={duration || 0}
        step={0.1}
        value={currentTime}
        onChange={(event) => seekTo(Number(event.currentTarget.value))}
        onKeyDown={onKeyDown}
        onPointerDown={() => setScrubbing(true)}
        onPointerUp={() => setScrubbing(false)}
        onPointerCancel={() => setScrubbing(false)}
        onBlur={() => setScrubbing(false)}
        disabled={disabled || duration <= 0}
        aria-label={label}
        aria-valuetext={clock(currentTime) + " / " + clock(duration)}
      />
      {tip && !disabled ? (
        <span className="media-seek__tip" style={{ "--media-tip-x": tip.x + "px" } as CSSProperties} aria-hidden="true">
          {clock(tip.time)}
        </span>
      ) : null}
    </div>
  );
}

interface SpeedMenuProps {
  rates: readonly number[];
  rate: number;
  onChange: (rate: number) => void;
  /** Portal target for the menu: the fullscreen element while fullscreen. */
  container?: Element | null;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

const SPEED_MENU_WIDTH = 132;
const MENU_GAP = 6;

/** Rate button that opens the app Menu anchored above it (below when there is no room). */
export function SpeedMenu({ rates, rate, onChange, container, onOpenChange, className }: SpeedMenuProps) {
  const t = useT();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const closedAt = useRef(0);
  const open = anchor !== null;

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  // Estimate first, then correct with the measured menu height so the menu
  // never covers its own button.
  useLayoutEffect(() => {
    if (!anchor) return;
    const button = buttonRef.current;
    const menu = (container ?? document.body).querySelector<HTMLElement>(".media-speed-menu");
    if (!button || !menu) return;
    const rect = button.getBoundingClientRect();
    const height = menu.getBoundingClientRect().height;
    const above = rect.top - height - MENU_GAP;
    const y = above >= 8 ? above : rect.bottom + MENU_GAP;
    if (Math.abs(y - anchor.y) > 0.5) setAnchor({ x: anchor.x, y });
  }, [anchor, container]);

  const toggle = () => {
    if (open) {
      setAnchor(null);
      return;
    }
    // The Menu closes itself on the mousedown that precedes this click.
    if (performance.now() - closedAt.current < 250) return;
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor({
      x: rect.left + rect.width / 2 - SPEED_MENU_WIDTH / 2,
      y: rect.top - (rates.length * 30 + 12) - MENU_GAP,
    });
  };

  const items: MenuEntry[] = rates.map((value) => ({
    id: "rate-" + value,
    label: value === 1 ? rateLabel(value) + " · " + t("media.speedNormal") : rateLabel(value),
    shortcut: value === rate ? "✓" : undefined,
    onSelect: () => onChange(value),
  }));

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={clsx("media-btn media-btn--text media-speed", className)}
        aria-label={t("media.speedValue", { rate: rateLabel(rate) })}
        aria-haspopup="menu"
        aria-expanded={open}
        data-tip={open ? undefined : t("media.speed")}
        data-tip-pos="top"
        data-active={rate !== 1 ? "true" : undefined}
        onClick={toggle}
      >
        {rateLabel(rate)}
      </button>
      {anchor ? (
        <Menu
          x={anchor.x}
          y={anchor.y}
          items={items}
          minWidth={SPEED_MENU_WIDTH}
          className="media-speed-menu"
          container={container}
          onClose={() => {
            closedAt.current = performance.now();
            setAnchor(null);
          }}
        />
      ) : null}
    </>
  );
}

interface VolumeControlProps {
  transport: MediaTransport;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/** Mute button; hovering it or keyboard focus opens a small slider popover. */
export function VolumeControl({ transport, onOpenChange, className }: VolumeControlProps) {
  const t = useT();
  const { level, muted, volume, toggleMute, setLevel } = transport;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const leaveTimer = useRef<number | null>(null);
  const open = hovered || focused;
  const percent = Math.round(level * 100);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(
    () => () => {
      if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    },
    [],
  );

  const muteLabel = muted || volume === 0 ? t("media.unmute") : t("media.mute");
  const Icon = level === 0 ? VolumeX : level < 0.5 ? Volume1 : Volume2;
  const style = { "--media-fill": percent + "%" } as CSSProperties;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const up = event.key === "ArrowRight" || event.key === "ArrowUp";
    const down = event.key === "ArrowLeft" || event.key === "ArrowDown";
    if (!up && !down) return;
    event.preventDefault();
    setLevel(level + (up ? VOLUME_STEP : -VOLUME_STEP));
  };

  return (
    <div
      className={clsx("media-volume", className)}
      data-open={open ? "true" : "false"}
      onPointerEnter={() => {
        if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
        setHovered(true);
      }}
      onPointerLeave={() => {
        leaveTimer.current = window.setTimeout(() => setHovered(false), 280);
      }}
      onFocus={(event) => {
        // Only keyboard focus pins the popover; a click on mute should not.
        if (event.target.matches(":focus-visible")) setFocused(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <MediaButton className="media-volume__mute" icon={Icon} label={muteLabel} tip={false} onClick={toggleMute} />
      <div className="media-volume__pop" role="group" aria-label={t("media.volume")}>
        <input
          type="range"
          className="media-volume__slider"
          min={0}
          max={1}
          step={0.01}
          value={level}
          onChange={(event) => setLevel(Number(event.currentTarget.value))}
          onKeyDown={onKeyDown}
          aria-label={t("media.volume")}
          aria-valuetext={percent + "%"}
          style={style}
        />
        <span className="media-volume__level" aria-hidden="true">
          {percent}%
        </span>
      </div>
    </div>
  );
}
