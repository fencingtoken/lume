import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { applyTheme, resolveTheme, themeMode } from "@/lib/theme";

export function useThemeSync(): void {
  const preference = useAppStore((state) => state.settings.theme);

  useEffect(() => {
    const themeId = applyTheme(preference);
    // Keep the native window chrome (traffic lights, menus, dialogs) in step with the app theme.
    if (isTauri) {
      void (async () => {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          await getCurrentWindow().setTheme(themeMode(themeId));
        } catch {
          // Older runtimes may not support per-window themes; the CSS theme already applied.
        }
      })();
    }
    if (preference !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      const resolved = applyTheme("system");
      if (isTauri) {
        void import("@tauri-apps/api/window")
          .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(themeMode(resolved)))
          .catch(() => undefined);
      }
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preference]);
}
