import type { StateCreator } from "zustand";
import type { DraftNotice } from "@/types";
import type { AppState } from "@/store/appState";
import {
  DRAFT_FLUSH_DELAY,
  DRAFT_PERSIST_DELAY,
  draftEditedAt,
  schedulePersist,
  withoutDrafts,
} from "@/store/persistence";

export interface EditorSlice {
  /**
   * Unsaved editor drafts, keyed by runtime tab id. Switching tabs unmounts the
   * viewer, so the draft is what lets an edit survive a tab switch. A debounced
   * copy is also written to the persisted state file (keyed by stable file
   * identity, see PersistedDraft) so a crash or relaunch can restore it.
   */
  drafts: Record<string, string>;
  /** Transient toast for restored drafts / drafts skipped by the size caps. */
  draftNotice: DraftNotice | null;
  /** Mark a tab dirty / clean. No-op when the flag already matches. */
  setTabDirty: (tabId: string, dirty: boolean) => void;
  /** Clear the dirty flag and remember the mtime of the saved version. */
  markTabSaved: (tabId: string, mtime: number) => void;
  /**
   * Remember the mtime of a completed save without touching the dirty flag or
   * drafts. Used when the editor changed while the write was in flight: disk
   * holds the saved version, but newer edits are still unsaved, so the tab must
   * stay dirty with its draft. The save supersedes any external-change warning
   * for the version it overwrote.
   */
  setTabSavedMtime: (tabId: string, mtime: number) => void;
  /**
   * Remember the mtime of the version an editor loaded, without touching the
   * dirty flag. It is the baseline for optimistic saves and rides along with a
   * persisted draft so a restart can still detect an external change.
   */
  setTabMtime: (tabId: string, mtime: number, size?: number) => void;
  /** Ask the active editor for a tab to save (increments saveToken). */
  requestSave: (tabId: string) => void;
  /** Ask every dirty text tab in the active workspace to save. */
  requestSaveAll: () => void;
  /** Flag (or clear) an on-disk change on a tab that has unsaved edits. */
  setTabExternalChange: (tabId: string, externalChange: boolean) => void;
  /** Clear a one-shot search line target after the viewer has revealed it. */
  consumeLineTarget: (tabId: string) => void;
  /** Keep the latest unsaved editor text so a tab switch cannot lose it. */
  setTabDraft: (tabId: string, text: string) => void;
  clearTabDraft: (tabId: string) => void;
  dismissDraftNotice: () => void;
}

export const createEditorSlice: StateCreator<AppState, [], [], EditorSlice> = (set, get) => ({
  drafts: {},
  draftNotice: null,

  setTabDirty(tabId, dirty) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || Boolean(tab.dirty) === dirty) return;
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId
          ? {
              ...item,
              dirty,
              // Editing a preview tab makes it permanent (VS Code behaviour); a
              // preview tab is never written to the crash-recovery payload.
              ...(dirty && item.preview ? { preview: false } : {}),
            }
          : item,
      ),
    }));
  },

  markTabSaved(tabId, mtime) {
    delete draftEditedAt[tabId];
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId
          ? { ...item, dirty: false, savedMtime: mtime, externalChange: false }
          : item,
      ),
      drafts: withoutDrafts(state.drafts, [tabId]),
    }));
    // The saved text must disappear from the recovery payload immediately.
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  setTabSavedMtime(tabId, mtime) {
    if (!Number.isFinite(mtime)) return;
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab) return;
    if (tab.savedMtime === mtime && !tab.externalChange) return;
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId ? { ...item, savedMtime: mtime, externalChange: false } : item,
      ),
    }));
    // A persisted draft carries savedMtime as its save baseline; move it along
    // so a restart does not mistake Lume's own write for an external change.
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  setTabMtime(tabId, mtime, size) {
    if (!Number.isFinite(mtime)) return;
    const tab = get().tabs.find((item) => item.id === tabId);
    // A dirty tab is a restored draft: its recorded baseline mtime is what makes
    // the next save detect an external change, so the freshly read disk mtime
    // must not replace it.
    if (!tab || tab.dirty) return;
    const readStat = typeof size === "number" && Number.isFinite(size) ? { mtime, size } : undefined;
    const sameStat = readStat
      ? tab.readStat?.mtime === mtime && tab.readStat.size === readStat.size
      : tab.readStat === undefined;
    if (tab.savedMtime === mtime && sameStat) return;
    set((state) => ({
      tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, savedMtime: mtime, readStat } : item)),
    }));
  },

  requestSave(tabId) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || tab.target.kind !== "file" || !tab.dirty) return;
    set((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId ? { ...item, saveToken: (item.saveToken ?? 0) + 1 } : item,
      ),
    }));
  },

  requestSaveAll() {
    const state = get();
    if (!state.tabs.some((tab) => tab.workspaceId === state.activeWorkspaceId && tab.dirty)) return;
    set((previous) => ({
      tabs: previous.tabs.map((tab) =>
        tab.workspaceId === previous.activeWorkspaceId && tab.dirty
          ? { ...tab, saveToken: (tab.saveToken ?? 0) + 1 }
          : tab,
      ),
    }));
  },

  setTabExternalChange(tabId, externalChange) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || Boolean(tab.externalChange) === externalChange) return;
    set((state) => ({
      tabs: state.tabs.map((item) => (item.id === tabId ? { ...item, externalChange } : item)),
    }));
  },

  consumeLineTarget(tabId) {
    set((state) => {
      let changed = false;
      const tabs = state.tabs.map((tab) => {
        if (tab.id !== tabId || tab.target.kind !== "file" || tab.target.line == null) return tab;
        changed = true;
        const { line: _line, column: _column, ...target } = tab.target;
        return { ...tab, target };
      });
      return changed ? { ...state, tabs } : state;
    });
    schedulePersist();
  },

  setTabDraft(tabId, text) {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab || !tab.dirty) return;
    if (get().drafts[tabId] === text) return;
    draftEditedAt[tabId] = Date.now();
    set((state) => ({ drafts: { ...state.drafts, [tabId]: text } }));
    // Debounced so a keystroke storm writes the state file at most ~2.5×/s.
    schedulePersist(DRAFT_PERSIST_DELAY);
  },

  clearTabDraft(tabId) {
    delete draftEditedAt[tabId];
    if (!(tabId in get().drafts)) return;
    set((state) => ({ drafts: withoutDrafts(state.drafts, [tabId]) }));
    schedulePersist(DRAFT_FLUSH_DELAY);
  },

  dismissDraftNotice() {
    if (get().draftNotice === null) return;
    set({ draftNotice: null });
  },
});
