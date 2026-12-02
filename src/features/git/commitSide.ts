/** Persisted width of the commit view's file list (the .commit-side pane). */
export const COMMIT_SIDE_KEY = "lume.git.commitSide";
export const COMMIT_SIDE_DEFAULT = 304;
export const COMMIT_SIDE_MIN = 220;
export const COMMIT_SIDE_MAX = 560;
/** The diff pane never shrinks below this, whatever the window width is. */
const DIFF_MIN = 320;

/** How wide the file list may be inside a body of this width. */
export function commitSideBounds(bodyWidth: number): { min: number; max: number } {
  const room = bodyWidth - DIFF_MIN;
  const max = Math.max(COMMIT_SIDE_MIN, Math.min(COMMIT_SIDE_MAX, room));
  return { min: COMMIT_SIDE_MIN, max };
}

export function clampCommitSide(width: number, bodyWidth: number): number {
  if (!Number.isFinite(width)) return COMMIT_SIDE_DEFAULT;
  const { min, max } = commitSideBounds(bodyWidth);
  return Math.round(Math.min(max, Math.max(min, width)));
}

/** The remembered width, or the default when there is none (or no storage). */
export function readCommitSide(): number {
  try {
    const raw = window.localStorage.getItem(COMMIT_SIDE_KEY);
    const value = raw === null ? Number.NaN : Number.parseInt(raw, 10);
    return Number.isFinite(value) ? value : COMMIT_SIDE_DEFAULT;
  } catch {
    return COMMIT_SIDE_DEFAULT;
  }
}

export function writeCommitSide(width: number): void {
  try {
    window.localStorage.setItem(COMMIT_SIDE_KEY, String(Math.round(width)));
  } catch {
    // Private mode or a full quota: the width just lasts for this session.
  }
}
