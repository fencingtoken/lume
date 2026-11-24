import { useCallback } from "react";
import { useT } from "@/i18n";
import { isTauri } from "@/lib/platform";

/**
 * Native confirmation with explicit localized labels.
 *
 * window.confirm() keeps the WebView's built-in English OK/Cancel buttons even
 * when Lume is set to Chinese; Tauri's dialog plugin accepts our own labels.
 * The browser mock keeps window.confirm so Playwright's dialog handlers work.
 */
export function useConfirm(): (message: string) => Promise<boolean> {
  const t = useT();
  return useCallback(
    async (message: string) => {
      if (isTauri) {
        try {
          const { confirm } = await import("@tauri-apps/plugin-dialog");
          return await confirm(message, {
            title: "Lume",
            kind: "warning",
            okLabel: t("common.confirm"),
            cancelLabel: t("common.cancel"),
          });
        } catch {
          // Fall through to the browser dialog.
        }
      }
      if (typeof window === "undefined" || typeof window.confirm !== "function") return false;
      return window.confirm(message);
    },
    [t],
  );
}
