import { useEffect } from "react";
import type { Tab } from "@/types";
import { focusedTabIdOf, useAppStore } from "@/store/appStore";
import { tabIdForDigit } from "@/store/tabHistory";
import { isMac, isModPressed } from "@/lib/platform";
import { resolveTheme, THEME_IDS } from "@/lib/theme";
import { goBack, goForward } from "@/features/navigation/navigation";
import { zoomKeyAction } from "@/lib/uiZoom";
import { zoomInterface } from "@/app/hooks/useUiZoom";
import { commitTabSwitcher, stepTabSwitcher } from "@/features/tabs/tabSwitcherState";
import { selectionSeed, setPendingSearchSeed } from "@/features/search/searchSeed";

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
};

/** A tab that shows one file: the target of the path copy shortcuts. */
type PathTab = Extract<Tab["target"], { kind: "file" | "git-diff" | "file-rev" }>;

function fileTargetOf(tab: Tab | undefined): PathTab | null {
  if (!tab) return null;
  const target = tab.target;
  if (target.kind === "file" || target.kind === "git-diff" || target.kind === "file-rev") {
    return target as PathTab;
  }
  return null;
}

function copyToClipboard(text: string): void {
  void import("@/lib/ipc").then(({ copyText }) => copyText(text));
}

/** The tab of the focused pane; the secondary pane wins while it has focus. */
function focusedTabOf(state: ReturnType<typeof useAppStore.getState>): Tab | undefined {
  const id = focusedTabIdOf(state);
  return id ? state.tabs.find((tab) => tab.id === id) : undefined;
}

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

      // ⌃Tab / ⌃⇧Tab walk the most-recently-used order and show the switcher
      // while ⌃ stays down (VS Code). Releasing ⌃ activates the highlighted tab.
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") {
        event.preventDefault();
        stepTabSwitcher(event.shiftKey ? -1 : 1);
        return;
      }

      // ⌃` toggles the bottom panel, the same panel as ⌘J.
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.code === "Backquote") {
        event.preventDefault();
        state.toggleTerminal();
        return;
      }

      // ⌥] / ⌥[: next / previous changed file not viewed yet; ⌥⇧]: mark the
      // focused diff viewed and open the next one; ⌥V: toggle viewed. Matched
      // by physical key (Option changes the typed character on macOS). Text
      // fields keep the keys, except the read-only diff editors.
      const reviewKey =
        event.altKey && !event.metaKey && !event.ctrlKey && !mod
          ? event.code === "BracketRight" || event.code === "BracketLeft" || (event.code === "KeyV" && !event.shiftKey)
          : false;
      if (
        reviewKey &&
        (!isTypingTarget(event.target) ||
          (event.target instanceof HTMLElement && event.target.closest(".diff-root") !== null))
      ) {
        event.preventDefault();
        if (event.code === "KeyV") {
          void state.toggleFocusedReviewed();
        } else if (event.shiftKey && event.code === "BracketRight") {
          void state.reviewStep(1, { onlyUnviewed: true, markCurrent: true });
        } else if (!event.shiftKey) {
          void state.reviewStep(event.code === "BracketRight" ? 1 : -1, { onlyUnviewed: true });
        }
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

      // ⌥⇧⌘C: copy the focused tab's workspace-relative path (VS Code macOS).
      if (event.altKey && event.shiftKey && mod && event.code === "KeyC") {
        event.preventDefault();
        const target = fileTargetOf(focusedTabOf(state));
        if (target?.relPath) copyToClipboard(target.relPath);
        return;
      }

      // ⌘⌥O: Open Workspace File… (a .code-workspace spec). Alt is checked
      // before Shift so ⌘⇧O (Open File…) never matches this branch.
      if (event.altKey && !event.shiftKey) {
        // ⌥⌘C: copy the focused tab's absolute path (VS Code macOS default).
        // Matched by physical key: Option changes the typed character on macOS.
        if (mod && event.code === "KeyC") {
          event.preventDefault();
          const target = fileTargetOf(focusedTabOf(state));
          if (target) copyToClipboard(target.path);
          return;
        }
        // ⌥⌘← / ⌥⌘→: previous / next tab, the alternate of ⇧⌘[ / ].
        if (mod && (event.code === "ArrowLeft" || event.code === "ArrowRight")) {
          event.preventDefault();
          state.activateRelativeTab(event.code === "ArrowLeft" ? -1 : 1);
          return;
        }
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
          // ⇧⌘F over a single-line selection seeds the search field with it.
          setPendingSearchSeed(selectionSeed());
          state.setSidebarView("search");
          return;
        }
        if (key === "t") {
          event.preventDefault();
          void state.reopenClosedTab();
          return;
        }
        if (event.code === "BracketLeft" || event.code === "BracketRight") {
          event.preventDefault();
          state.activateRelativeTab(event.code === "BracketLeft" ? -1 : 1);
          return;
        }
        if (key === "c") {
          const target = fileTargetOf(focusedTabOf(state));
          if (target) {
            event.preventDefault();
            copyToClipboard(target.path);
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
      if (key === "f" && !event.altKey && !event.shiftKey) {
        const active = document.activeElement;
        const inEditor = active instanceof HTMLElement && active.closest(".cm-editor") !== null;
        if (!inEditor && (!isTypingTarget(event.target) || (active instanceof HTMLElement && active.closest(".xterm") !== null))) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent("lume:find"));
          return;
        }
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
        // The focused split pane owns the close command.
        const id = focusedTabIdOf(state);
        if (id) state.closeTab(id);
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
      // ⌘1…⌘8: the Nth tab; ⌘9: the last tab (Safari, Chrome, VS Code).
      if (/^[1-9]$/.test(event.key)) {
        const tabs = state.tabs.filter((tab) => tab.workspaceId === state.activeWorkspaceId);
        const id = tabIdForDigit(tabs, Number(event.key));
        if (id) {
          event.preventDefault();
          state.activateTab(id);
        }
        return;
      }

      // Never let the WebView handle browser-level shortcuts that would reload or navigate.
      if (!isTypingTarget(event.target) && key === "u") {
        event.preventDefault();
      }
    };

    // Releasing ⌃ commits the switcher. Registered here, not in the switcher
    // component, so a very fast ⌃Tab tap (state rendered after the keyup)
    // still commits instead of leaving the list open.
    const keyUpHandler = (event: KeyboardEvent) => {
      if (event.key === "Control") commitTabSwitcher();
    };
    window.addEventListener("keydown", handler);
    window.addEventListener("keyup", keyUpHandler);
    return () => {
      window.removeEventListener("keydown", handler);
      window.removeEventListener("keyup", keyUpHandler);
    };
  }, []);
}
