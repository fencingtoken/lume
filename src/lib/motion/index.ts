/**
 * Lume motion kit (docs/MOTION.md, "Motion kit"). Framework-free: React
 * wrappers live in src/hooks/useMotion.ts.
 */
export { MOTION, EASE, EXIT_FALLBACK_SLACK } from "./timing";
export {
  REDUCED_MOTION_QUERY,
  REDUCE_MOTION_ATTR,
  prefersReducedMotion,
  systemPrefersReducedMotion,
  settingReducesMotion,
  onReducedMotionChange,
} from "./reducedMotion";
export { FLIP_ID, flip, measureFlip } from "./flip";
export type { FlipOptions, FlipSnapshot } from "./flip";
export { PRESENCE_ID, playPresence, waitForAnimations } from "./presence";
export type { PresenceTiming, WaitOptions, WaitResult } from "./presence";
export { MOTION_PAUSED_ATTR, installMotionPause, isMotionPaused, pauseWhenHidden, setMotionPaused } from "./pause";
