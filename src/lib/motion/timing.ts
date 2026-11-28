/**
 * Motion timing shared by JS choreography. CSS owns the same values as
 * --motion-* custom properties in src/styles/tokens.css; timing.test.ts keeps
 * the two in sync. See docs/MOTION.md.
 */
export const MOTION = {
  /** press / hover feedback, exits, --motion-fast */
  fast: 120,
  /** small surface enter, --motion-base */
  base: 180,
  /** legacy large reveal (drawers, palette), --motion-slow; prefer base */
  slow: 280,
  /** file tree: rows below a toggled folder slide (FLIP), --motion-tree-slide */
  treeSlide: 160,
  /** file tree: one entering row, --motion-tree-enter */
  treeEnter: 110,
  /** file tree: entrance stagger step (top-down), --motion-tree-enter-step */
  treeEnterStep: 6,
  /** file tree: one leaving row, --motion-tree-leave */
  treeLeave: 96,
  /** file tree: exit stagger step (bottom-up), --motion-tree-leave-step */
  treeLeaveStep: 8,
  /** file tree: is-revealing lifetime = max(slide, enter + step x cap) */
  treeReveal: 160,
  /** file tree: leaving copies lifetime = max(slide, leave + step x cap) */
  treeCollapse: 160,
  /** tab close: the leaving tab's ghost fades (the store already removed it), --motion-tab-exit */
  tabExit: 120,
  /** tab bar: neighbours FLIP into place after close/reorder, drag make-way, --motion-tab-slide (motion-tabs) */
  tabSlide: 160,
  /** tab bar: active indicator slides to the newly selected tab, --motion-tab-indicator (motion-tabs) */
  tabIndicator: 160,
  /** tab bar: preview (italic) -> kept (upright) label crossfade, --motion-tab-keep (motion-tabs) */
  tabKeep: 180,
  /** split view: secondary pane + divider enter from the right, --motion-split-enter (motion-tabs) */
  splitEnter: 180,
  /** split view: secondary pane ghost leaves to the right, --motion-split-exit (motion-tabs) */
  splitExit: 120,
  /** terminal drawer exit */
  terminalExit: 180,
  /** outline panel exit */
  outlineExit: 200,
  /** modal exit */
  modalExit: 140,
  /** code viewer: external-change line tint fade, --motion-change-wash (motion-code) */
  changeWash: 2400,
  /** code viewer: same-file smooth jump scroll, --motion-jump-scroll (motion-code) */
  jumpScroll: 180,
  /** tooltip intent delay before a cold hover shows its tip, --motion-hover-delay */
  hoverDelay: 360,
  /** tooltip warm start: a tip hidden this recently lets the next one show at once, --motion-hover-warm */
  hoverWarm: 300,
  /** stagger step and count cap; total stays <= ~96ms */
  staggerStep: 12,
  staggerCap: 8,
} as const;

/** Easing curves, mirroring --motion-ease-* (WAAPI needs the literal string). */
export const EASE = {
  standard: "cubic-bezier(0.32, 0.72, 0, 1)",
  emphasized: "cubic-bezier(0.16, 1, 0.3, 1)",
  /** chevron only: about 1-2% overshoot */
  spring: "cubic-bezier(0.34, 1.16, 0.36, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
} as const;

/**
 * Slack added to an exit's own end time before the presence fallback fires.
 * The fallback only matters when "finish" never comes (paused, detached,
 * display:none); it never shortens a running exit.
 */
export const EXIT_FALLBACK_SLACK = 80;
