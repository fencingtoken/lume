import { useEffect } from "react";
import { useAppStore } from "@/store/appStore";
import { isMac, isModPressed } from "@/lib/platform";
import { resolveTheme, THEME_IDS } from "@/lib/theme";
import { goBack, goForward } from "@/features/navigation/navigation";
import { zoomKeyAction } from "@/lib/uiZoom";
import { zoomInterface } from "@/app/hooks/useUiZoom";

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
};

/**
 * Go Back / Go Forward with the VS Code defaults: Ctrl+- / Ctrl+Shift+- on
 * macOS, Alt+Left / Alt+Right elsewhere. Text fields keep these keys; code
 * editors bind the same keys in their own keymap.
 */
function navigationDirection(event: KeyboardEvent): "back" | "forward" | null {
  if (isTypingTarget(event.target)) return null;
  if (isMac) {
    if (!event.ctrlKey || event.metaKey || event.altKey) return null;
    const minus = event.code === "Minus" || event.key === "-" || event.key === "_";
    if (!minus) return null;
    return event.shiftKey ? "forward" : "back";
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (event.key === "ArrowLeft") return "back";
  if (event.key === "ArrowRight") return "forward";
  return null;
}

export function useGlobalShortcuts(): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // CodeMirror and inputs get first refusal (Mod-f, Mod-g, arrow keys…).
      if (event.defaultPrevented) return;
      const state = useAppStore.getState();
      const mod = isModPressed(event);
      const key = event.key.toLowerCase();

      if (event.key === "Escape") {
        if (state.welcomeOpen && state.workspaces.length > 0) {
          state.setWelcomeOpen(false);
          event.preventDefault();
          return;
        }
        if (state.paletteOpen) {
          state.setPaletteOpen(false);
          event.preventDefault();
        } else if (state.quickOpenOpen) {
          state.setQuickOpenOpen(false);
          event.preventDefault();
        } else if (state.settingsOpen) {
          state.setSettingsOpen(false);
          event.preventDefault();
        } else if (state.shortcutsOpen) {
          state.setShortcutsOpen(false);
          event.preventDefault();
        }
        return;
      }

      if (event.ctrlKey && !event.metaKey && event.key === "Tab") {
        event.preventDefault();
        const tabs = state.tabs.filter((tab) => tab.workspaceId === state.activeWorkspaceId);
        if (tabs.length < 2) return;
        const index = tabs.findIndex((tab) => tab.id === state.activeTabId);
        const next = (index + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
        state.activateTab(tabs[next].id);
        return;
      }

      const direction = navigationDirection(event);
      if (direction) {
        event.preventDefault();
        if (direction === "back") goBack();
        else goForward();
        return;
      }

      if (!mod) return;

      // ⌘= / ⌘⇧= / ⌘- / ⌘0: interface zoom. A focused viewer with its own zoom
      // (image, PDF, Word, PowerPoint) handles these keys first and calls
      // preventDefault, which the defaultPrevented check above honours.
      const zoom = zoomKeyAction(event);
      if (zoom) {
        event.preventDefault();
        zoomInterface(zoom);
        return;
      }

      // ⌘⌥O: Open Workspace File… (a .code-workspace spec). Alt is checked
      // before Shift so ⌘⇧O (Open File…) never matches this branch.
      if (event.altKey && !event.shiftKey) {
        if (key === "o") {
          event.preventDefault();
          void state.openWorkspaceFileInteractive();
          return;
        }
        // ⌘⌥A: Toggle Git Blame. Matched by physical key: Option changes the
        // typed character on macOS (⌥A is "å").
        if (event.code === "KeyA") {
          event.preventDefault();
          state.toggleBlame();
          return;
        }
      }

      if (event.shiftKey) {
        if (key === "f") {
          event.preventDefault();
          state.setSidebarView("search");
          return;
        }
        if (key === "c") {
          const tab = state.tabs.find((item) => item.id === state.activeTabId);
          if (tab && (tab.target.kind === "file" || tab.target.kind === "git-diff" || tab.target.kind === "file-rev")) {
            // Capture the path before the async import: narrowing does not survive
            // the closure once TabTarget gained the pathless "file-diff" kind.
            const path = tab.target.path;
            event.preventDefault();
            void import("@/lib/ipc").then(({ copyText }) => copyText(path));
          }
          return;
        }
        if (key === "o") {
          // VS Code muscle memory: ⌘⇧O is "Open File…". The old outline
          // shortcut moved to ⌘⇧U (and the native View menu matches).
          event.preventDefault();
          void state.openFileInteractive();
          return;
        }
        if (key === "u") {
          event.preventDefault();
          state.toggleOutline();
          return;
        }
        if (key === "e") {
          event.preventDefault();
          state.setSidebarView("files");
          return;
        }

      }

      if (key === "s") {
        // Save the active editor through the store token; CodeMirror also
        // handles Mod-s while focused, which prevents this branch.
        event.preventDefault();
        if (event.altKey) state.requestSaveAll();
        else if (state.activeTabId) state.requestSave(state.activeTabId);
        return;
      }
      if (key === "k") {
        event.preventDefault();
        state.setPaletteOpen(!state.paletteOpen);
        return;
      }
      if (key === "p") {
        event.preventDefault();
        state.setQuickOpenOpen(true);
        return;
      }
      if (key === ",") {
        event.preventDefault();
        state.setSettingsOpen(true);
        return;
      }
      if (key === "/") {
        event.preventDefault();
        state.setShortcutsOpen(true);
        return;
      }
      if (key === "b") {
        event.preventDefault();
        state.toggleSidebar();
        return;
      }
      if (key === "j") {
        event.preventDefault();
        state.toggleTerminal();
        return;
      }
      if (key === "w") {
        event.preventDefault();
        if (state.activeTabId) state.closeTab(state.activeTabId);
        return;
      }
      if (key === "o") {
        event.preventDefault();
        void state.addWorkspaceInteractive();
        return;
      }
      if (key === "r") {
        event.preventDefault();
        state.refreshWorkspace();
        return;
      }
      if (key === "l") {
        event.preventDefault();
        const current = resolveTheme(state.settings.theme, state.settings);
        const index = THEME_IDS.indexOf(current);
        state.updateSettings({ theme: THEME_IDS[(index + 1) % THEME_IDS.length] });
        return;
      }
      if (/^[1-9]$/.test(event.key)) {
        const tabs = state.tabs.filter((tab) => tab.workspaceId === state.activeWorkspaceId);
        const tab = tabs[Number(event.key) - 1];
        if (tab) {
          event.preventDefault();
          state.activateTab(tab.id);
        }
        return;
      }

      // Never let the WebView handle browser-level shortcuts that would reload or navigate.
      if (!isTypingTarget(event.target) && key === "u") {
        event.preventDefault();
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
