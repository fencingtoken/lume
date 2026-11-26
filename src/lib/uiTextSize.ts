/**
 * Interface text size: Small / Standard / Large set the interface base size
 * (the 13px row text) to 12 / 13 / 14px. The CSS lives in styles/tokens.css:
 * each size overrides the --fs-* steps and the row heights derived from them
 * on :root[data-ui-text-size]. Standard sets no attribute, so it is exactly the
 * token defaults. Code, document and terminal font sizes are separate settings.
 */
export const UI_TEXT_SIZES = ["small", "standard", "large"] as const;
export type UiTextSize = (typeof UI_TEXT_SIZES)[number];
export const UI_TEXT_SIZE_DEFAULT: UiTextSize = "standard";

/** Fired on window after the root attribute changes; detail is the size. */
export const UI_TEXT_SIZE_EVENT = "lume:ui-text-size";

export function normalizeUiTextSize(value: unknown): UiTextSize {
  return (UI_TEXT_SIZES as readonly unknown[]).includes(value) ? (value as UiTextSize) : UI_TEXT_SIZE_DEFAULT;
}

/**
 * Last applied size, mirrored outside the persisted settings so the boot
 * module can set it before the first paint (settings load asynchronously).
 */
const CACHE_KEY = "lume.uiTextSize";

export function readCachedUiTextSize(): UiTextSize {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CACHE_KEY) : null;
    return normalizeUiTextSize(raw);
  } catch {
    return UI_TEXT_SIZE_DEFAULT;
  }
}

function writeCachedUiTextSize(size: UiTextSize): void {
  try {
    if (size === UI_TEXT_SIZE_DEFAULT) localStorage.removeItem(CACHE_KEY);
    else localStorage.setItem(CACHE_KEY, size);
  } catch {
    // Storage may be unavailable; the persisted setting still applies after load.
  }
}

/** Sets data-ui-text-size on the root element; Standard removes it. */
export function applyUiTextSize(value: unknown): UiTextSize {
  const size = normalizeUiTextSize(value);
  writeCachedUiTextSize(size);
  const root = typeof document !== "undefined" ? document.documentElement : null;
  if (!root) return size;
  const current = normalizeUiTextSize(root.getAttribute("data-ui-text-size"));
  if (size === UI_TEXT_SIZE_DEFAULT) root.removeAttribute("data-ui-text-size");
  else root.setAttribute("data-ui-text-size", size);
  if (current !== size && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(UI_TEXT_SIZE_EVENT, { detail: size }));
  }
  return size;
}
