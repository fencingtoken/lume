import { EASE, EXIT_FALLBACK_SLACK } from "./timing";
import { prefersReducedMotion } from "./reducedMotion";

export type WaitResult = "finished" | "timeout" | "none" | "aborted";

export interface WaitOptions {
  /** Include descendants' animations (default false: the element only). */
  subtree?: boolean;
  /**
   * Lower bound for the fallback, in ms. The fallback is the later of this and
   * the animations' own remaining time + EXIT_FALLBACK_SLACK, so it never cuts
   * a running exit short; it only fires when "finish" never arrives
   * (paused in a hidden window, display:none, detached).
   */
  timeoutMs?: number;
  /** Abort (e.g. the surface re-opened) to resolve "aborted" at once. */
  signal?: AbortSignal;
}

function remainingMs(animation: Animation): number {
  const timing = animation.effect?.getComputedTiming();
  const end = Number(timing?.endTime ?? 0);
  const now = Number(animation.currentTime ?? 0);
  const rate = Math.abs(animation.playbackRate) || 1;
  const left = animation.playbackRate < 0 ? now : end - now;
  return Number.isFinite(left) ? Math.max(0, left) / rate : 0;
}

/**
 * Resolves when the finite animations currently on `target` (CSS animations,
 * CSS transitions and WAAPI) finish, with a timeout fallback. Call it right
 * after applying the exit class: getAnimations() flushes style, so the exit
 * animation is already listed. Infinite loops are ignored.
 */
export function waitForAnimations(target: Element, options: WaitOptions = {}): Promise<WaitResult> {
  const { signal } = options;
  if (signal?.aborted) return Promise.resolve("aborted");
  const running =
    typeof target.getAnimations === "function"
      ? target
          .getAnimations({ subtree: options.subtree ?? false })
          .filter((animation) => animation.playState !== "finished" && Number.isFinite(remainingMs(animation)))
          .filter((animation) => Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)))
      : [];
  if (running.length === 0) return Promise.resolve("none");
  const ownTime = Math.max(...running.map(remainingMs)) + EXIT_FALLBACK_SLACK;
  const fallback = Math.max(options.timeoutMs ?? 0, ownTime);

  return new Promise<WaitResult>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: WaitResult) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => settle("aborted");
    signal?.addEventListener("abort", onAbort);
    timer = setTimeout(() => settle("timeout"), fallback);
    // A cancelled animation (class removed, element hidden) also ends the wait.
    void Promise.allSettled(running.map((animation) => animation.finished)).then(() => settle("finished"));
  });
}

export interface PresenceTiming {
  /** Entrance duration in ms. */
  duration: number;
  /** Exit duration in ms (default: 2/3 of the entrance; exits are faster). */
  exitDuration?: number;
  /** Entrance curve; the exit plays it backwards (default EASE.emphasized). */
  easing?: string;
  /** Animation id that pairs enter and exit (default "lm-presence"). */
  id?: string;
  reduced?: boolean;
}

export const PRESENCE_ID = "lm-presence";

/**
 * One reversible enter/exit animation per element. Opening plays
 * `keyframes` forward; closing plays the same Animation backwards at the
 * faster exit rate. Toggling mid-flight changes direction from the current
 * position instead of restarting. Await `.finished` of the returned
 * animation (or waitForAnimations) before unmounting. Returns null when motion
 * is reduced: the caller applies the end state at once.
 */
export function playPresence(
  element: Element,
  keyframes: Keyframe[],
  open: boolean,
  timing: PresenceTiming,
): Animation | null {
  const id = timing.id ?? PRESENCE_ID;
  const existing = element.getAnimations().find((animation) => animation.id === id);
  if (timing.reduced ?? prefersReducedMotion()) {
    existing?.cancel();
    return null;
  }
  const exitDuration = timing.exitDuration ?? Math.round((timing.duration * 2) / 3);
  const rate = open ? 1 : -(timing.duration / Math.max(1, exitDuration));
  let animation = existing;
  if (!animation) {
    animation = element.animate(keyframes, {
      duration: timing.duration,
      easing: timing.easing ?? EASE.emphasized,
      fill: "both",
      id,
    });
    // A finished entrance hands the element back to its CSS state.
    animation.addEventListener("finish", function onFinish(this: Animation) {
      if (this.playbackRate > 0) this.cancel();
    });
    // A fresh exit starts from the fully-entered end.
    if (!open) animation.currentTime = timing.duration;
  }
  animation.updatePlaybackRate(rate);
  if (animation.playState !== "running") animation.play();
  return animation;
}
