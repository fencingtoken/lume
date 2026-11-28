import { create } from "zustand";
import { APP_VERSION } from "@/lib/defaults";
import { updater, type UpdateCheckResult } from "@/lib/ipc";
import { platform } from "@/lib/platform";
import { useAppStore } from "@/store/appStore";
import { confirmUnsavedBeforeExit, persistBeforeExit } from "@/store/exitFlow";
import { checkAllowed, errorKind, reduceUpdate, type UpdateEvent, type UpdateInfo, type UpdatePhase } from "./policy";

/**
 * Windows installs by running the NSIS installer, which exits Lume, so the
 * install waits for the restart click (after the unsaved-edits prompt). macOS
 * swaps the bundle right after the download; the restart only relaunches.
 */
const INSTALLS_ON_RESTART = platform === "windows";

export type ManualCheckResult =
  | { kind: "upToDate"; version: string }
  | { kind: "found"; version: string }
  | { kind: "failed" }
  | null;

interface UpdateStoreState {
  phase: UpdatePhase;
  popoverOpen: boolean;
  checking: boolean;
  /** Last automatic or manual attempt (success or failure), epoch ms; drives the scheduler. */
  lastAttemptAt: number | null;
  /** Outcome of the last manual check, for the settings row and the palette. */
  manualResult: ManualCheckResult;
  /** Why the app cannot replace itself, when update_location said so. */
  locationReason: string | null;
  dispatch: (event: UpdateEvent) => void;
  check: (source: "auto" | "manual") => Promise<ManualCheckResult>;
  setPopoverOpen: (open: boolean) => void;
  install: () => Promise<void>;
  cancel: () => Promise<void>;
  later: () => void;
  skip: () => void;
  restart: () => Promise<void>;
}

declare global {
  interface Window {
    /** e2e only (DEV builds): milliseconds added to the update scheduler's clock. */
    __lumeE2eUpdateClockOffset?: number;
    /** e2e only (DEV builds): launch check delay override. */
    __lumeE2eUpdateStartupMs?: number;
  }
}

/** The scheduler's clock; e2e suites shift it to cross the 6-hour mark. */
export function updateClock(): number {
  const offset = import.meta.env.DEV && typeof window !== "undefined" ? (window.__lumeE2eUpdateClockOffset ?? 0) : 0;
  return Date.now() + offset;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const toInfo = (result: UpdateCheckResult | null): UpdateInfo | null =>
  result ? { version: result.version, currentVersion: result.currentVersion, date: result.date, notes: result.notes } : null;

/** Bumped by every download start and cancel; a stale download's callbacks are ignored. */
let downloadToken = 0;

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  phase: { kind: "idle" },
  popoverOpen: false,
  checking: false,
  lastAttemptAt: null,
  manualResult: null,
  locationReason: null,

  dispatch(event) {
    set((state) => ({ phase: reduceUpdate(state.phase, event) }));
  },

  async check(source) {
    const manual = source === "manual";
    if (get().checking) return null;
    // Never disturb a download or an installed update; a manual check just shows it.
    if (!checkAllowed(get().phase)) {
      if (manual) set({ popoverOpen: true });
      return null;
    }
    set({ checking: true, lastAttemptAt: updateClock(), ...(manual ? { manualResult: null } : {}) });
    let result: ManualCheckResult = null;
    try {
      const info = toInfo(await updater.check());
      const app = useAppStore.getState();
      app.updateSettings({ lastUpdateCheckAt: Date.now() });
      get().dispatch({ type: "checked", info, skipped: app.settings.skippedUpdateVersion, manual });
      const phase = get().phase;
      result =
        phase.kind === "available"
          ? { kind: "found", version: phase.info.version }
          : { kind: "upToDate", version: info?.currentVersion ?? APP_VERSION };
    } catch {
      // Offline or GitHub unreachable: stay quiet and wait for the next period.
      result = { kind: "failed" };
    } finally {
      set({ checking: false });
    }
    if (manual) set({ manualResult: result });
    return result;
  },

  setPopoverOpen(open) {
    set({ popoverOpen: open });
  },

  async install() {
    const start = get().phase;
    if (start.kind !== "available" && start.kind !== "error") return;
    const info = start.info;
    const location = await updater.location().catch(() => ({ writable: true, reason: null }));
    set({ locationReason: location.reason });
    if (!location.writable) {
      get().dispatch({ type: "start" });
      get().dispatch({ type: "failed", error: location.reason === "dmg" ? "notWritableDmg" : "notWritable", message: "" });
      return;
    }
    const token = ++downloadToken;
    get().dispatch({ type: "start" });
    const download = () =>
      updater.download(info.version, (progress) => {
        if (token === downloadToken) get().dispatch({ type: "progress", downloaded: progress.downloaded, total: progress.total });
      });
    try {
      try {
        await download();
      } catch (error) {
        // The native side lost the checked update (it was re-checked meanwhile): check once more.
        if (!messageOf(error).startsWith("STALE") || token !== downloadToken) throw error;
        await updater.check();
        await download();
      }
    } catch (error) {
      if (token !== downloadToken) return;
      const message = messageOf(error);
      if (message.startsWith("CANCELLED")) return;
      get().dispatch({ type: "failed", error: errorKind(message, location.reason), message });
      return;
    }
    if (token !== downloadToken) return;
    get().dispatch({ type: "downloaded" });
    if (!INSTALLS_ON_RESTART) {
      try {
        await updater.install();
      } catch (error) {
        const message = messageOf(error);
        get().dispatch({ type: "failed", error: errorKind(message, location.reason), message });
        return;
      }
    }
    get().dispatch({ type: "installed" });
  },

  async cancel() {
    if (get().phase.kind !== "downloading") return;
    downloadToken += 1;
    get().dispatch({ type: "cancel" });
    await updater.cancel().catch(() => undefined);
  },

  later() {
    get().dispatch({ type: "later" });
    set({ popoverOpen: false });
  },

  skip() {
    const phase = get().phase;
    if (phase.kind !== "available" && phase.kind !== "error") return;
    useAppStore.getState().updateSettings({ skippedUpdateVersion: phase.info.version });
    get().dispatch({ type: "skip" });
    set({ popoverOpen: false });
  },

  async restart() {
    if (get().phase.kind !== "ready") return;
    // The same prompt as quitting; cancelling keeps the "Restart to finish" button.
    if (!(await confirmUnsavedBeforeExit("update.unsavedRestart"))) {
      get().dispatch({ type: "restartCancelled" });
      set({ popoverOpen: true });
      return;
    }
    await persistBeforeExit();
    try {
      // Windows: the installer exits Lume and starts the new version itself.
      if (INSTALLS_ON_RESTART) await updater.install();
      else await updater.restart();
    } catch (error) {
      const message = messageOf(error);
      get().dispatch({ type: "failed", error: errorKind(message), message });
      set({ popoverOpen: true });
    }
  },
}));
