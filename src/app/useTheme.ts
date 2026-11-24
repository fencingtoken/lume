import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import { isTauri } from "@/lib/platform";
import { applyTheme, resolveTheme, THEMES, themeMode } from "@/lib/theme";

export function useThemeSync(): void {
  const preference = useAppStore((state) => state.settings.theme);

  useEffect(() => {
    const themeId = applyTheme(preference);
    const background = THEMES.find((theme) => theme.id === themeId)?.background ?? "#f1f3f5";
    // Keep the native window chrome and the window background in step with the
    // app theme. The background is what shows in newly exposed pixels while a
    // live resize / zoom is still waiting for the WebView to repaint.
    if (isTauri) {
      void (async () => {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          const current = getCurrentWindow();
          await current.setTheme(themeMode(themeId));
          await current.setBackgroundColor(background);
        } catch {
          // Older runtimes may not support these window properties; CSS already applied.
        }
      })();
    }
    if (preference !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      const resolved = applyTheme("system");
      const background = THEMES.find((theme) => theme.id === resolved)?.background ?? "#f1f3f5";
      if (isTauri) {
        void import("@tauri-apps/api/window")
          .then(async ({ getCurrentWindow }) => {
            const current = getCurrentWindow();
            await current.setTheme(themeMode(resolved));
            await current.setBackgroundColor(background);
          })
          .catch(() => undefined);
      }
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preference]);
}
