import { useAppStore } from "@/store/appStore";

declare global {
  interface Window {
    /** Dev-server browser mock only: readiness probe for the e2e harness. */
    __lumeE2e?: { ready(): boolean };
  }
}

/**
 * True once the store has hydrated and the primary pane shows its first
 * viewer: a lazily loaded viewer has mounted (the pane body is no longer
 * empty) and a code viewer has replaced its loading skeleton. Panes without a
 * tab count as ready once their welcome/empty state is rendered.
 */
function ready(): boolean {
  const state = useAppStore.getState();
  if (!state.hydrated) return false;
  if (!document.querySelector(".app")) return state.bootError != null;
  const body = document.querySelector(".app-viewer__pane--primary > .app-viewer__pane-body");
  if (!body) return true;
  return body.childElementCount > 0 && body.querySelector(".code-skeleton") === null;
}

/**
 * Exposes window.__lumeE2e so the e2e harness can wait for the app instead of
 * for network silence. main.tsx loads this module only under the dev server's
 * browser mock (import.meta.env.DEV and not inside Tauri), so production
 * bundles never contain it.
 */
export function installE2eReady(): void {
  window.__lumeE2e = { ready };
}
