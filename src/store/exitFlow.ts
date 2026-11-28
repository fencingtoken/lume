import { translate, type TKey } from "@/i18n";
import { flushPendingDrafts } from "@/lib/drafts";
import { isTauri } from "@/lib/platform";
import { useAppStore } from "@/store/appStore";

/** Upper bound for the final state save on quit: generous, since a few MB of
 * drafts can take a while, but a hung save must not block quitting forever. */
const FINAL_SAVE_TIMEOUT_MS = 10_000;

/**
 * The unsaved-edits prompt shared by quitting (useWindowCloseGuard) and the
 * update restart. Resolves true when nothing is dirty or the user confirmed.
 */
export async function confirmUnsavedBeforeExit(messageKey: TKey): Promise<boolean> {
  const state = useAppStore.getState();
  if (!state.tabs.some((tab) => tab.dirty)) return true;
  const language = state.settings.language;
  const message = translate(language, messageKey);
  if (isTauri) {
    const { confirm } = await import("@tauri-apps/plugin-dialog");
    return confirm(message, {
      title: "Lume",
      kind: "warning",
      okLabel: translate(language, "common.confirm"),
      cancelLabel: translate(language, "common.cancel"),
    });
  }
  // Browser mock: window.confirm, so Playwright's dialog handlers decide.
  return typeof window.confirm === "function" ? window.confirm(message) : false;
}

/** Flush debounced editor text, then wait (bounded) for the final state save. */
export async function persistBeforeExit(): Promise<void> {
  // Flush any debounced editor text before the forced persist so a quit right
  // after typing still restores the last keystrokes.
  flushPendingDrafts();
  // Wait for the final save (it queues behind any save in flight); the bound
  // only keeps a hung save from blocking the quit.
  await Promise.race([
    useAppStore.getState().persistNow(true),
    new Promise((resolve) => window.setTimeout(resolve, FINAL_SAVE_TIMEOUT_MS)),
  ]);
}
