import { isTauri } from "@/lib/platform";

/**
 * The window buttons of the custom title bar (Windows only: macOS keeps its
 * native traffic lights). Failures never reject: a window API that is missing
 * (browser mock, a platform without the permission) falls back to recording
 * the intent, so the title bar stays responsive and the browser e2e can
 * assert what a click asked for.
 */

export type MaximizeAction = "maximize" | "restore";
export type WindowControlAction = "minimize" | "toggle-maximize" | "close";

/** Maximize asks for restore while the window is maximized. */
export function maximizeAction(maximized: boolean): MaximizeAction {
  return maximized ? "restore" : "maximize";
}

/** Browser-side event so e2e (and the mock) can observe a control click. */
export const WINDOW_CONTROL_EVENT = "lume:window-control";

interface WindowControlLog {
  actions: WindowControlAction[];
  maximized: boolean;
}

function log(): WindowControlLog | null {
  if (typeof window === "undefined") return null;
  const holder = window as unknown as { __LUME_WINDOW_CONTROLS__?: WindowControlLog };
  holder.__LUME_WINDOW_CONTROLS__ ??= { actions: [], maximized: false };
  return holder.__LUME_WINDOW_CONTROLS__;
}

function record(action: WindowControlAction): void {
  const state = log();
  if (!state) return;
  state.actions.push(action);
  if (action === "toggle-maximize") state.maximized = !state.maximized;
  window.dispatchEvent(new CustomEvent(WINDOW_CONTROL_EVENT, { detail: action }));
}

export interface WindowControls {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  /** Resolves to the unsubscribe; a no-op promise in the browser mock. */
  onResized(handler: () => void): Promise<() => void>;
}

async function current() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

/** Tauri window API when available, otherwise the recording mock. */
export const windowControls: WindowControls = {
  async minimize() {
    if (!isTauri) return record("minimize");
    try {
      await (await current()).minimize();
    } catch {
      record("minimize");
    }
  },
  async toggleMaximize() {
    if (!isTauri) return record("toggle-maximize");
    try {
      await (await current()).toggleMaximize();
    } catch {
      record("toggle-maximize");
    }
  },
  async close() {
    if (!isTauri) return record("close");
    try {
      await (await current()).close();
    } catch {
      record("close");
    }
  },
  async isMaximized() {
    if (!isTauri) return log()?.maximized ?? false;
    try {
      return await (await current()).isMaximized();
    } catch {
      return log()?.maximized ?? false;
    }
  },
  async onResized(handler) {
    if (!isTauri) {
      const listener = () => handler();
      window.addEventListener(WINDOW_CONTROL_EVENT, listener);
      return () => window.removeEventListener(WINDOW_CONTROL_EVENT, listener);
    }
    try {
      const stop = await (await current()).onResized(() => handler());
      return stop;
    } catch {
      return () => undefined;
    }
  },
};
