import { useEffect } from "react";

export function useThemeCrossfade(reducedMotion: boolean): void {
  // Theme crossfade on chrome only (base.css excludes code/Markdown text).
  useEffect(() => {
    if (reducedMotion) return;
    const root = document.documentElement;
    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (!root.dataset.theme) return;
      root.classList.add("lm-theme-transition");
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        root.classList.remove("lm-theme-transition");
        timer = null;
      }, 320);
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      observer.disconnect();
      if (timer !== null) window.clearTimeout(timer);
      root.classList.remove("lm-theme-transition");
    };
  }, [reducedMotion]);
}
