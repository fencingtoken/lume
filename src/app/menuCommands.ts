import { useAppStore } from "@/store/appStore";
import { zoomInterface } from "@/app/hooks/useUiZoom";
import { runCliCommand } from "@/features/command/commands";
import { goBack, goForward } from "@/features/navigation/navigation";
import { windowControls } from "@/app/windowControls";

/**
 * Routes one native-menu command id to the store. The macOS menu bar emits
 * "lume://menu" events; on Windows the menu bar is gone (custom title bar), so
 * the command palette sends the same ids through `window.dispatchEvent` — one
 * handler keeps both platforms on exactly the same code.
 */
export function runMenuCommand(payload: string): void {
  const state = useAppStore.getState();
  switch (payload) {
    case "open-file":
      void state.openFileInteractive();
      break;
    case "open-workspace-file":
      void state.openWorkspaceFileInteractive();
      break;
    case "open-folder":
      void state.addWorkspaceInteractive();
      break;
    case "open-folder-as-workspace":
      void state.openFolderAsWorkspaceInteractive();
      break;
    case "refresh":
      state.refreshWorkspace();
      break;
    case "save":
      // The focused split pane owns the save command.
      state.requestSaveFocused();
      break;
    case "save-all":
      state.requestSaveAll();
      break;
    case "undo":
    case "redo": {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest(".cm-editor")) {
        window.dispatchEvent(
          new CustomEvent("lume:editor-command", { detail: payload }),
        );
      } else {
        // Native inputs/textareas still use WebKit's undo manager.
        document.execCommand(payload);
      }
      break;
    }
    case "find":
      window.dispatchEvent(new CustomEvent("lume:find"));
      break;
    case "reopen-closed-tab":
      void state.reopenClosedTab();
      break;
    case "toggle-terminal":
      state.toggleTerminal();
      break;
    case "go-back":
      goBack();
      break;
    case "go-forward":
      goForward();
      break;
    case "toggle-sidebar":
      state.toggleSidebar();
      break;
    case "toggle-outline":
      state.toggleOutline();
      break;
    case "shortcuts":
      state.setShortcutsOpen(true);
      break;
    // Menu clicks always zoom the interface, whatever has focus.
    case "zoom-in":
      zoomInterface("in");
      break;
    case "zoom-out":
      zoomInterface("out");
      break;
    case "zoom-reset":
      zoomInterface("reset");
      break;
    // Only reachable from the command palette: macOS quits through the native
    // menu, which the Rust side handles directly, and the renderer never sees
    // a "quit" event there.
    case "quit":
      void windowControls.close();
      break;
    case "cli-install":
      void runCliCommand("install");
      break;
    case "cli-uninstall":
      void runCliCommand("uninstall");
      break;
    default:
      break;
  }
}
