import { useEffect, useState } from "react";
import { useAppStore } from "@/store/appStore";
import { applyUiZoom, stepUiZoom, type UiZoomAction } from "@/lib/uiZoom";

const INDICATOR_EVENT = "lume:ui-zoom";

/**
 * One interface zoom step, shared by the keyboard shortcuts and the native
 * View menu. Viewers with their own zoom consume the keys before this runs.
 */
export function zoomInterface(action: UiZoomAction): number {
  const state = useAppStore.getState();
  const next = stepUiZoom(state.settings.uiZoom, action);
  if (next !== state.settings.uiZoom) state.updateSettings({ uiZoom: next });
  // Also at the 80/150 limits, so a press that cannot zoom further still answers.
  window.dispatchEvent(new CustomEvent(INDICATOR_EVENT, { detail: next }));
  return next;
}

/**
 * Applies the persisted level once settings have loaded. Before that the
 * store holds defaults; the boot module already applied the cached level.
 */
export function useUiZoomSync(hydrated: boolean): void {
  const uiZoom = useAppStore((state) => state.settings.uiZoom);
  useEffect(() => {
    if (hydrated) applyUiZoom(uiZoom);
  }, [hydrated, uiZoom]);
}

/** The level to flash after a zoom command, or null once it has faded. */
export function useZoomIndicator(): number | null {
  const [level, setLevel] = useState<number | null>(null);
  useEffect(() => {
    let timer: number | undefined;
    const onZoom = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail !== "number") return;
      setLevel(detail);
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setLevel(null), 1100);
    };
    window.addEventListener(INDICATOR_EVENT, onZoom);
    return () => {
      window.removeEventListener(INDICATOR_EVENT, onZoom);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
  return level;
}
