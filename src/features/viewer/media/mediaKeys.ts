/**
 * Pure keyboard and formatting rules shared by the audio and video players.
 * React-free so the unit tests can run it directly.
 */

/** Visible skip buttons and Shift+arrows: the podcast-player convention. */
export const SKIP_SECONDS = 15;
/** Plain arrows: a fine nudge, as in browser and Apple players. */
export const NUDGE_SECONDS = 5;
export const VOLUME_STEP = 0.05;

export const AUDIO_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const VIDEO_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export type MediaKind = "audio" | "video";

export type MediaKeyAction =
  | { type: "toggle" }
  | { type: "skip"; seconds: number }
  | { type: "volume"; delta: number }
  | { type: "mute" }
  | { type: "fullscreen" };

export interface KeyInput {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/** What kind of element currently holds focus, as far as the shortcuts care. */
export type FocusKind = "typing" | "range" | "button" | "other";

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "radio", "range", "reset", "submit", "color", "file", "image"]);

export function focusKindOf(target: EventTarget | null): FocusKind {
  if (!target || typeof (target as Element).tagName !== "string") return "other";
  const element = target as HTMLElement;
  const tag = element.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select" || element.isContentEditable) return "typing";
  if (tag === "input") {
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
    if (type === "range") return "range";
    return NON_TEXT_INPUTS.has(type) ? "button" : "typing";
  }
  if (tag === "button" || element.getAttribute("role") === "button" || element.getAttribute("role") === "menuitem") {
    return "button";
  }
  return "other";
}

/**
 * Maps a keydown inside a player to an action, or null to leave the key alone.
 * Never fires while typing or with Cmd/Ctrl/Alt (app shortcuts win). Space on a
 * focused button stays the button's own click; a focused range keeps its arrows.
 */
export function mediaKeyAction(input: KeyInput, focus: FocusKind, kind: MediaKind): MediaKeyAction | null {
  if (focus === "typing" || input.metaKey || input.ctrlKey || input.altKey) return null;
  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  const step = input.shiftKey ? SKIP_SECONDS : NUDGE_SECONDS;
  const arrowsOwned = focus === "range";
  switch (key) {
    case " ":
    case "Spacebar":
      return focus === "button" ? null : { type: "toggle" };
    case "k":
      return kind === "video" ? { type: "toggle" } : null;
    case "ArrowLeft":
      return arrowsOwned ? null : { type: "skip", seconds: -step };
    case "ArrowRight":
      return arrowsOwned ? null : { type: "skip", seconds: step };
    case "j":
      return kind === "video" ? { type: "skip", seconds: -SKIP_SECONDS } : null;
    case "l":
      return kind === "video" ? { type: "skip", seconds: SKIP_SECONDS } : null;
    case "ArrowUp":
      return arrowsOwned ? null : { type: "volume", delta: VOLUME_STEP };
    case "ArrowDown":
      return arrowsOwned ? null : { type: "volume", delta: -VOLUME_STEP };
    case "m":
      return { type: "mute" };
    case "f":
      return kind === "video" ? { type: "fullscreen" } : null;
    default:
      return null;
  }
}

/** m:ss or h:mm:ss; non-finite or negative input reads 0:00. */
export function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return hours + ":" + String(minutes).padStart(2, "0") + ":" + String(rest).padStart(2, "0");
  return minutes + ":" + String(rest).padStart(2, "0");
}

/** 1 -> "1×", 1.25 -> "1.25×", 0.5 -> "0.5×". */
export function rateLabel(rate: number): string {
  return String(Math.round(rate * 100) / 100) + "×";
}

/** File name without its last extension, for the display title. */
export function displayTitle(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}
