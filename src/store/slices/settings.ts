import type { StateCreator } from "zustand";
import type { AppSettings } from "@/types";
import { DEFAULT_SETTINGS } from "@/lib/defaults";
import type { AppState } from "@/store/appState";
import { schedulePersist } from "@/store/persistence";

export interface SettingsSlice {
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  resetSettings: () => void;
}

export const createSettingsSlice: StateCreator<AppState, [], [], SettingsSlice> = (set, get) => ({
  settings: DEFAULT_SETTINGS,

  updateSettings(patch) {
    set((state) => ({ settings: { ...state.settings, ...patch } }));
    schedulePersist();
  },

  // Restores every setting except the interface language and the update
  // bookkeeping (a skipped version and the last check time are not preferences).
  resetSettings() {
    set((state) => ({
      settings: {
        ...DEFAULT_SETTINGS,
        language: state.settings.language,
        skippedUpdateVersion: state.settings.skippedUpdateVersion,
        lastUpdateCheckAt: state.settings.lastUpdateCheckAt,
      },
    }));
    schedulePersist();
  },
});
