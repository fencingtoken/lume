

/** LocalStorage key for the split-view divider position (0.25–0.75). */
export const SPLIT_RATIO_KEY = "lume.split.ratio";

export const SPLIT_RATIO_MIN = 0.25;

export const SPLIT_RATIO_MAX = 0.75;

/** Clamp any divider value into the supported 25–75% band. */
export function clampSplitRatio(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, value));
}

/** Restore the last divider position; missing/broken storage falls back to 50%. */
export function readSplitRatio(): number {
  try {
    const raw = Number.parseFloat(window.localStorage.getItem(SPLIT_RATIO_KEY) ?? "");
    return Number.isFinite(raw) ? clampSplitRatio(raw) : 0.5;
  } catch {
    return 0.5;
  }
}

/** Persisting the divider preference is best effort, like the diff ratio. */
export function persistSplitRatio(value: number): void {
  try {
    window.localStorage.setItem(SPLIT_RATIO_KEY, String(clampSplitRatio(value)));
  } catch {
    // Ignore storage failures (private mode / disabled storage).
  }
}
