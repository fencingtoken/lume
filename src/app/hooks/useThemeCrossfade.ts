import { useEffect } from "react";
import { MOTION, waitForAnimations } from "@/lib/motion";

export function useThemeCrossfade(reducedMotion: boolean): void {
  // Theme crossfade on chrome only (base.css excludes code/Markdown text).
  // The class goes when the colour transitions it starts have finished
  // (fallback: --motion-slow plus slack), not on a fixed timer.
  useEffect(() => {
    if (reducedMotion) return;
    const root = document.documentElement;
    let controller: AbortController | null = null;
    const observer = new MutationObserver(() => {
      if (!root.dataset.theme) return;
      controller?.abort();
      const current = new AbortController();
      controller = current;
      root.classList.add("lm-theme-transition");
      // getAnimations flushes style, so the transitions this class starts are seen.
      const probe = document.querySelector(".app") ?? document.body;
      void waitForAnimations(probe, { subtree: true, timeoutMs: MOTION.slow, signal: current.signal }).then((result) => {
        if (result === "aborted") return;
        root.classList.remove("lm-theme-transition");
        if (controller === current) controller = null;
      });
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      observer.disconnect();
      controller?.abort();
      root.classList.remove("lm-theme-transition");
    };
  }, [reducedMotion]);
}
