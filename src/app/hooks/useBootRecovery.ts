import { useEffect, useRef } from "react";
import { useAppStore } from "@/store/appStore";
import { translate } from "@/i18n";
import { preloadViewerFor } from "@/features/viewer/ViewerPane";

/**
 * Requests the viewer chunks of the restored visible tabs the moment the store
 * hydrates. The store notifies subscribers synchronously, before React renders
 * the shell, so the chunk download overlaps that first render.
 */
function preloadRestoredViewers(): void {
  const unsubscribe = useAppStore.subscribe((state) => {
    if (!state.hydrated) return;
    unsubscribe();
    for (const id of [state.activeTabId, state.secondaryTabId]) {
      const tab = id ? state.tabs.find((item) => item.id === id) : undefined;
      if (tab) preloadViewerFor(tab);
    }
  });
}

/** Starts the store once and turns a boot that never resolves into an error. */
export function useBootRecovery(hydrated: boolean): void {
  const init = useAppStore((state) => state.init);
  const booted = useRef(false);

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    if (!useAppStore.getState().hydrated) preloadRestoredViewers();
    void init();
  }, [init]);

  // A boot that never resolves used to leave the static logo forever. In dev,
  // reload once (HMR/WebView can be left in a bad state); if it stalls again,
  // surface an actionable error instead of an infinite splash.
  useEffect(() => {
    if (hydrated) {
      try {
        window.sessionStorage.removeItem("lume:boot-auto-reload");
      } catch {
        // Storage can be unavailable; recovery still works without it.
      }
      return;
    }
    const timer = window.setTimeout(() => {
      if (useAppStore.getState().hydrated) return;
      let retried = false;
      try {
        retried = window.sessionStorage.getItem("lume:boot-auto-reload") === "1";
      } catch {
        // Treat unavailable storage as already retried so we do not loop.
        retried = true;
      }
      if (import.meta.env.DEV && !retried) {
        try {
          window.sessionStorage.setItem("lume:boot-auto-reload", "1");
        } catch {
          // Ignore and fall through.
        }
        window.location.reload();
        return;
      }
      useAppStore.setState({
        hydrated: true,
        welcomeOpen: true,
        bootError: translate(useAppStore.getState().settings.language, "boot.stalled"),
      });
    }, 6000);
    return () => window.clearTimeout(timer);
    // `t` is a new function on every render; depending on it re-ran this
    // effect (and its storage write) on every App render.
  }, [hydrated]);
}
