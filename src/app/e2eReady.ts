import { useAppStore } from "@/store/appStore";
import { persistState } from "@/store/persistence";

/**
 * The app modules the e2e suites load from the page. A dev server imports
 * them by source URL; a static test build cannot (its URLs are hashed). This
 * map is the one stable way to reach the SAME module instance the app runs:
 * a suite store write must be visible to the app, and a suite mock call must
 * hit the mock instance the app's ipc module loaded. Each loader is a dynamic
 * import, so nothing extra lands in the startup path.
 */
const moduleLoaders = {
  appStore: () => import("@/store/appStore"),
  navigationHistory: () => import("@/store/navigationHistory"),
  persistence: () => import("@/store/persistence"),
  defaults: () => import("@/lib/defaults"),
  ipc: () => import("@/lib/ipc"),
  mock: () => import("@/mock"),
  markdown: () => import("@/features/viewer/markdown/markdown"),
  tableFit: () => import("@/features/viewer/markdown/tableFitDom"),
  sanitize: () => import("@/features/viewer/markdown/sanitize"),
  devHarness: () => import("@/features/viewer/markdown/live/devHarness"),
  nativeDrop: () => import("@/features/explorer/nativeDrop"),
  updateStore: () => import("@/features/update/updateStore"),
  codemirrorView: () => import("@codemirror/view"),
};

export type E2eModuleName = keyof typeof moduleLoaders;

declare global {
  interface Window {
    /** Dev-server browser mock only: readiness probe for the e2e harness. */
    __lumeE2e?: {
      ready(): boolean;
      /** Captures (or refreshes) the pristine state a later reset() restores. */
      capture(): void;
      /** Restores that state in-page; false when the URL changed since capture. */
      reset(): Promise<boolean>;
      /** Loads an app module instance for a suite (same instance as the app). */
      module(name: E2eModuleName): Promise<Record<string, unknown>>;
    };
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

/* ------------------------------------------------------------------ */
/* In-page reset for e2e page reuse                                    */
/* ------------------------------------------------------------------ */

// The full store state (data + action references) as it was right after the
// first load of the current URL. Page reuse means one page serves several
// suites; restoring this snapshot is the reset, so a suite never pays a page
// load. Only the test build installs this module (DEV seams in main.tsx).
type Snapshot = { state: Record<string, unknown>; search: string; hash: string };

let baseline: Snapshot | null = null;

function cloneState(): Record<string, unknown> {
  const source = useAppStore.getState() as unknown as Record<string, unknown>;
  const state: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "function") {
      state[key] = value;
      continue;
    }
    try {
      state[key] = typeof structuredClone === "function" ? structuredClone(value) : value;
    } catch {
      state[key] = value;
    }
  }
  return state;
}

function dataOf(state: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(state).filter(([, value]) => typeof value !== "function"));
}

function capture(): void {
  if (baseline && baseline.search === location.search && baseline.hash === location.hash) return;
  baseline = { state: cloneState(), search: location.search, hash: location.hash };
}

const frames = (count: number) =>
  new Promise<void>((done) => {
    const tick = (left: number) => (left <= 0 ? done() : requestAnimationFrame(() => tick(left - 1)));
    tick(count);
  });

const TRANSIENT_UI = [".palette", ".quickopen", ".app-dialog", ".app-menu", ".app-toast", ".ws-switcher-pop"];

/**
 * Restores the captured state without a navigation. Steps: stop a queued
 * persistence write, drop the case's storage, restore every store field (which
 * also unmounts its overlays through React), dismiss any toast that is still
 * leaving, then assert the page really is clean: no transient overlay visible
 * and every store data field equal to the snapshot. A failed assertion throws,
 * so a suite that would have run against dirty state fails instead.
 */
async function reset(): Promise<boolean> {
  if (!baseline) return false;
  if (baseline.search !== location.search || baseline.hash !== location.hash) return false;
  // The previous case may have a debounced save queued; it would write that
  // case's session over the clean one.
  persistState.pending = false;
  if (persistState.timer !== null) {
    window.clearTimeout(persistState.timer);
    persistState.timer = null;
  }
  sessionStorage.clear();
  localStorage.clear();
  const previous = useAppStore.getState();
  useAppStore.setState({ ...baseline.state } as unknown as Parameters<typeof useAppStore.setState>[0], true);
  // Subscribers of the replaced state may have queued a write for the snapshot
  // itself; that is the clean state, so let it be. Drop mock session scopes
  // and any focus/selection a case left behind.
  (window as Window & { __lumeMockResetSession?: () => void }).__lumeMockResetSession?.();
  document.querySelectorAll<HTMLElement>(".app-toast__close").forEach((node) => node.click());
  (document.activeElement as HTMLElement | null)?.blur?.();
  await frames(3);
  const leftovers = TRANSIENT_UI.filter((selector) =>
    [...document.querySelectorAll(selector)].some((element) => element.getClientRects().length > 0),
  );
  if (leftovers.length) throw new Error("page reset left overlays open: " + leftovers.join(", "));
  const now = dataOf(useAppStore.getState() as unknown as Record<string, unknown>);
  const want = dataOf(baseline.state);
  const changed = [...new Set([...Object.keys(now), ...Object.keys(want)])].filter(
    (key) => JSON.stringify(now[key]) !== JSON.stringify(want[key]) && key !== "hydrated",
  );
  if (changed.length) throw new Error("page reset left store state behind: " + changed.join(", "));
  // Do not let the superseded store instance keep a subscriber alive.
  void previous;
  return true;
}

/**
 * Exposes window.__lumeE2e so the e2e harness can wait for the app instead of
 * for network silence. main.tsx loads this module only under the dev server's
 * browser mock (import.meta.env.DEV and not inside Tauri), so production
 * bundles never contain it.
 */
export function installE2eReady(): void {
  window.__lumeE2e = { ready, capture, reset, module: (name) => moduleLoaders[name]() };
}
