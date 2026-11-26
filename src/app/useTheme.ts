import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { applyContrast, applyTheme, THEMES, themeMode } from "@/lib/theme";
import type { ThemeId } from "@/types";

/** Keep the native window chrome and the window background in step with the app theme. */
function syncNativeWindow(themeId: ThemeId): void {
  if (!isTauri) return;
  // The background is what shows in newly exposed pixels while a live resize /
  // zoom is still waiting for the WebView to repaint.
  const background = THEMES.find((theme) => theme.id === themeId)?.background ?? "#f1f3f5";
  void import("@tauri-apps/api/window")
    .then(async ({ getCurrentWindow }) => {
      const current = getCurrentWindow();
      await current.setTheme(themeMode(themeId));
      await current.setBackgroundColor(background);
    })
    // Older runtimes may not support these window properties; CSS already applied.
    .catch(() => undefined);
}

export function useThemeSync(): void {
  const preference = useAppStore((state) => state.settings.theme);
  const systemLightTheme = useAppStore((state) => state.settings.systemLightTheme);
  const systemDarkTheme = useAppStore((state) => state.settings.systemDarkTheme);

  useEffect(() => {
    const pairing = { systemLightTheme, systemDarkTheme };
    syncNativeWindow(applyTheme(preference, pairing));
    if (preference !== "system") return;
    // A system appearance change only rewrites data-theme; useThemeCrossfade
    // watches that attribute and runs the usual crossfade.
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => syncNativeWindow(applyTheme("system", pairing));
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preference, systemLightTheme, systemDarkTheme]);

  // macOS "Increase contrast": no setting, always follows the system.
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-contrast: more)");
    const onChange = () => applyContrast(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => {
      media.removeEventListener("change", onChange);
      applyContrast(false);
    };
  }, []);
}
