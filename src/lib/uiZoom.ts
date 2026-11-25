import { isTauri } from "@/lib/platform";

/** Interface zoom levels in percent, smallest first. */
export const UI_ZOOM_LEVELS = [80, 90, 100, 110, 125, 150] as const;
export const UI_ZOOM_DEFAULT = 100;

export type UiZoomAction = "in" | "out" | "reset";

/** Snaps any stored value onto the nearest supported level. */
export function normalizeUiZoom(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return UI_ZOOM_DEFAULT;
  let best: number = UI_ZOOM_LEVELS[0];
  for (const level of UI_ZOOM_LEVELS) {
    if (Math.abs(level - value) < Math.abs(best - value)) best = level;
  }
  return best;
}

/** The level after one zoom step; clamps at the ends of the list. */
export function stepUiZoom(current: number, action: UiZoomAction): number {
  if (action === "reset") return UI_ZOOM_DEFAULT;
  const levels: readonly number[] = UI_ZOOM_LEVELS;
  const index = levels.indexOf(normalizeUiZoom(current));
  const next = action === "in" ? index + 1 : index - 1;
  return levels[Math.min(levels.length - 1, Math.max(0, next))];
}

interface ZoomKeyEvent {
  key: string;
  code?: string;
  altKey: boolean;
}

/**
 * Which zoom step a key press asks for: "=" / "+" in, "-" / "_" out, "0"
 * reset. Alt never zooms; callers decide whether Cmd/Ctrl must be held.
 */
export function zoomKeyAction(event: ZoomKeyEvent): UiZoomAction | null {
  if (event.altKey) return null;
  const { key, code } = event;
  if (key === "=" || key === "+" || code === "Equal" || code === "NumpadAdd") return "in";
  if (key === "-" || key === "_" || code === "Minus" || code === "NumpadSubtract") return "out";
  if (key === "0" || code === "Digit0" || code === "Numpad0") return "reset";
  return null;
}

/**
 * Keys a viewer with its own zoom claims, with or without ⌘, while it has
 * focus. Matches the interface zoom keys so the two never both react.
 */
export function isZoomKey(key: string): boolean {
  return key === "=" || key === "+" || key === "-" || key === "_" || key === "0";
}

/**
 * Last applied level, mirrored outside the persisted settings so the next
 * launch can zoom before the asynchronous settings load (no flash at 100%).
 */
const CACHE_KEY = "lume.uiZoom";

export function readCachedUiZoom(): number {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CACHE_KEY) : null;
    return raw === null ? UI_ZOOM_DEFAULT : normalizeUiZoom(Number(raw));
  } catch {
    return UI_ZOOM_DEFAULT;
  }
}

function writeCachedUiZoom(level: number): void {
  try {
    if (level === UI_ZOOM_DEFAULT) localStorage.removeItem(CACHE_KEY);
    else localStorage.setItem(CACHE_KEY, String(level));
  } catch {
    // Storage may be unavailable; the persisted setting still applies after load.
  }
}

let appliedLevel: number | null = null;

/**
 * Applies the level to the whole interface: the native webview zoom in the
 * desktop build (layout reflows like Safari's page zoom), CSS zoom on the
 * root element in the browser build.
 */
export function applyUiZoom(value: number): void {
  const level = normalizeUiZoom(value);
  writeCachedUiZoom(level);
  if (appliedLevel === level) return;
  appliedLevel = level;
  const root = typeof document !== "undefined" ? document.documentElement : null;
  root?.setAttribute("data-ui-zoom", String(level));
  if (!isTauri) {
    if (root) root.style.zoom = level === UI_ZOOM_DEFAULT ? "" : String(level / 100);
    return;
  }
  void import("@tauri-apps/api/webview")
    .then(({ getCurrentWebview }) => getCurrentWebview().setZoom(level / 100))
    .catch(() => {
      // Runtimes without webview zoom stay at 100%.
    });
}
