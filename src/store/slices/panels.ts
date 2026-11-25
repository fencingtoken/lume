import type { StateCreator } from "zustand";
import type { SidebarView } from "@/types";
import type { AppState } from "@/store/appState";
import { schedulePersist } from "@/store/persistence";
import type { SearchRequest } from "@/store/types";

// Monotonic id for search requests; never reset, so a stale token can not
// clear a newer request.
let searchRequestSeq = 0;

export interface PanelsSlice {
  sidebarView: SidebarView;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  terminalOpen: boolean;
  paletteOpen: boolean;
  quickOpenOpen: boolean;
  settingsOpen: boolean;
  shortcutsOpen: boolean;
  welcomeOpen: boolean;
  searchFocusToken: number;
  /** Pending request the search panel applies and runs, then clears. */
  searchRequest: SearchRequest | null;
  setSidebarView: (view: SidebarView) => void;
  /** Show the search view pre-filled with `request` and run it. */
  requestSearch: (request: Omit<SearchRequest, "token">) => void;
  /** Clear a request the panel has applied (ignored for a newer token). */
  consumeSearchRequest: (token: number) => void;
  toggleSidebar: () => void;
  setOutlineOpen: (open: boolean) => void;
  toggleOutline: () => void;
  setTerminalOpen: (open: boolean) => void;
  toggleTerminal: () => void;
  setPaletteOpen: (open: boolean) => void;
  setQuickOpenOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
  setWelcomeOpen: (open: boolean) => void;
}

export const createPanelsSlice: StateCreator<AppState, [], [], PanelsSlice> = (set, get) => ({
  sidebarView: "files",
  sidebarOpen: true,
  outlineOpen: true,
  terminalOpen: false,
  paletteOpen: false,
  quickOpenOpen: false,
  settingsOpen: false,
  shortcutsOpen: false,
  welcomeOpen: false,
  searchFocusToken: 0,
  searchRequest: null,

  setSidebarView(view) {
    set((state) => ({
      sidebarView: view,
      sidebarOpen: true,
      searchFocusToken: view === "search" ? state.searchFocusToken + 1 : state.searchFocusToken,
    }));
    schedulePersist();
  },

  requestSearch(request) {
    get().setSidebarView("search");
    searchRequestSeq += 1;
    set({ searchRequest: { ...request, token: searchRequestSeq } });
  },

  consumeSearchRequest(token) {
    if (get().searchRequest?.token === token) set({ searchRequest: null });
  },

  toggleSidebar() {
    set((state) => ({ sidebarOpen: !state.sidebarOpen }));
    schedulePersist();
  },

  setOutlineOpen(open) {
    set({ outlineOpen: open });
    schedulePersist();
  },

  toggleOutline() {
    set((state) => ({ outlineOpen: !state.outlineOpen }));
    schedulePersist();
  },

  setTerminalOpen(open) {
    set({ terminalOpen: open });
    schedulePersist();
  },

  toggleTerminal() {
    set((state) => ({ terminalOpen: !state.terminalOpen }));
    schedulePersist();
  },

  setPaletteOpen(open) {
    set({ paletteOpen: open, quickOpenOpen: open ? false : get().quickOpenOpen });
  },

  setQuickOpenOpen(open) {
    set({ quickOpenOpen: open, paletteOpen: open ? false : get().paletteOpen });
  },

  setSettingsOpen(open) {
    set({ settingsOpen: open });
  },

  setShortcutsOpen(open) {
    set({ shortcutsOpen: open });
  },

  setWelcomeOpen(open) {
    set({ welcomeOpen: open });
  },
});
