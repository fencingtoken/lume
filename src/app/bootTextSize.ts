// Imported by bootZoom.ts, before the styles and the app: sets the cached
// interface text size so a launch at Large does not paint one frame at
// Standard, then follows the persisted setting once the store has loaded.
import { applyUiTextSize, readCachedUiTextSize } from "@/lib/uiTextSize";

applyUiTextSize(readCachedUiTextSize());

void import("@/store/appStore").then(({ useAppStore }) => {
  const sync = (state: ReturnType<typeof useAppStore.getState>) => {
    // Before hydration the store holds defaults; the cached size stays.
    if (state.hydrated) applyUiTextSize(state.settings.uiTextSize);
  };
  sync(useAppStore.getState());
  useAppStore.subscribe((state, previous) => {
    if (state.hydrated !== previous.hydrated || state.settings.uiTextSize !== previous.settings.uiTextSize) sync(state);
  });
});
